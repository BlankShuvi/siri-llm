import { base64ToBytes, bytesToBase64, bytesToUtf8, mimeByName, sniffMime } from "./bytes.mjs";
import { USER_AGENT } from "./constants.mjs";
import { fetch } from "./deps.mjs";
import { headerOf } from "./headers.mjs";
import { UpstreamError, failureText, fetchWithRetry } from "./llm.mjs";
import { log } from "./log.mjs";
import { CHUNK_CHARS, MAX_CHUNKS } from "./state.mjs";

/** 单张图片 / 单个远程附件的大小上限（与本地图片分块上限一致，约 9 MB） */
export const MAX_MEDIA_BYTES = (MAX_CHUNKS * CHUNK_CHARS * 3) / 4;
/** 单次请求最多拉取几个远程图片/文件 */
const MAX_REMOTE_ATTACHMENTS = 4;
/** 纯文本附件解码上限（字符数） */
const MAX_TEXT_FILE_CHARS = 60_000;
/** 单个远程附件下载超时上限（秒） */
const ATTACHMENT_TIMEOUT = 15;
/** 客户端按需网页抓取的限制：最多 2 个网址、单页最多 8 秒、原文本截取 160 KB、提纯正文最多 12,000 字 */
const MAX_FETCH_URLS = 2;
const WEB_FETCH_TIMEOUT = 8;
const MAX_HTML_CHARS = 160_000;
const MAX_WEB_CHARS = 12_000;
/** 执行附件下载或网页抓取时，至少给后面的模型调用留出这么多秒 */
const RESERVE_SECONDS = 5;

const TEXT_MIMES = /* @__PURE__ */ new Set(["application/json", "application/xml", "application/javascript", "application/ecmascript", "application/x-yaml", "application/yaml", "application/toml", "application/x-sh", "application/sql", "application/csv", "application/xhtml+xml"]);
const MEDIA_EXT = /\.(?:png|jpe?g|webp|gif|bmp|ico|svg|mp4|mov|webm|mp3|wav|m4a|zip|tar|gz|7z|rar|dmg|exe|apk|ipa)(?:[?#]|$)/i;
const URL_MATCH = /https?:\/\/[^\s<>"{}|\\^`[\]\u0080-\uffff]+/gi;
const TRAILING_PUNCT = /[.,;:!?'"\)\]\}>]+$/;
const HTML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

const megabytes = size => (Math.ceil(size / 1e5) / 10).toFixed(1);

/**
 * 判断该 MIME 或文件名是否属于纯文本/代码类附件（解码为文本后所有对话模型均可直接理解）。
 * @param {string} mime MIME 类型
 * @param {string} [filename] 文件名
 * @returns {boolean} 是否应按纯文本解码
 */
export function isTextMime(mime, filename = "") {
	const value = String(mime ?? "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (value.startsWith("text/") || TEXT_MIMES.has(value) || value.endsWith("+json") || value.endsWith("+xml")) return true;
	if (!value || value === "application/octet-stream") {
		const guessed = mimeByName(filename);
		return guessed.startsWith("text/") || TEXT_MIMES.has(guessed);
	}
	return false;
}

/**
 * 下载二进制资源（用于画图结果下载、远程图片 URL 与远程文件附件拉取）。
 * @param {string} url 资源地址
 * @param {{timeout:number,policy?:string,accept?:string,maxBytes?:number,label?:string}} options 超时、策略与大小上限
 * @returns {Promise<{bytes:Uint8Array,contentType:string}>} 字节与 Content-Type
 * @throws {UpstreamError} 网络失败、非 2xx、非二进制或超限时
 */
export async function downloadBinary(url, { timeout, policy, accept = "*/*", maxBytes = MAX_MEDIA_BYTES, allowEmpty = false, label = "下载文件" }) {
	let response;
	try {
		response = await fetchWithRetry({ url, method: "GET", headers: { Accept: accept, "User-Agent": USER_AGENT }, timeout, "binary-mode": true, ...(policy && { policy }) });
	} catch (error) {
		throw new UpstreamError(`${label}失败：${failureText(error)}`);
	}
	if (response.status < 200 || response.status >= 300) throw new UpstreamError(`${label}失败：HTTP ${response.status}`, response.status);
	const data = response.bodyBytes ?? response.body;
	if (!ArrayBuffer.isView(data)) throw new UpstreamError(`${label}失败：拿到的不是二进制数据。`);
	const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	if (!allowEmpty && bytes.length === 0) throw new UpstreamError(`${label}失败：文件内容为空。`);
	if (bytes.length > maxBytes) throw new UpstreamError(`${label}失败：文件太大（${megabytes(bytes.length)} MB），超过了 ${megabytes(maxBytes)} MB 上限。`);
	return { bytes, contentType: headerOf(response.headers, "content-type") };
}

/** 把纯文本附件包成清晰的文件块，附带文件名与截断提示 */
function formatTextFile(filename, text, truncated = false) {
	const name = String(filename ?? "").trim() || "附件";
	const suffix = truncated ? "\n[文件内容过长，已截断]" : "";
	return `[文件：${name}]\n${text.trim()}${suffix}`;
}

/** 把内联文本文件解码成文本 part；非文本文件原样返回 */
function decodeInlineTextFile(part) {
	if (part.type !== "file" || !isTextMime(part.mime, part.filename)) return part;
	const { text, truncated } = bytesToUtf8(base64ToBytes(part.data), MAX_TEXT_FILE_CHARS);
	return { type: "text", text: formatTextFile(part.filename, text, truncated) };
}

/** 从 URL 路径末尾取一个可读文件名 */
function nameFromUrl(url) {
	const clean = String(url ?? "").split(/[?#]/)[0];
	const segment = clean.slice(clean.lastIndexOf("/") + 1);
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/**
 * 预处理消息里的远程图片（image_url）、远程文件（file_url）与内联纯文本文件（file）：
 * - 内联纯文本文件直接解码为带文件名标题的文本块，兼容所有模型；
 * - 远程图片下载并识别真实格式后转为 base64 image，供识图、视觉智能与原图改图复用；
 * - 远程文件下载后按真实类型转为 image、纯文本块或二进制 file（如 PDF）；
 * - 下载失败、超时或超出数量上限时替换为清晰占位说明，不中断对话。
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @param {{left:()=>number,policy?:string,fetchImages?:boolean}} options 时间预算、请求策略、是否需要拉取远程图片
 * @returns {Promise<{role:string,parts:object[]}[]>} 解析后的消息（不修改入参）
 */
export async function resolveAttachments(messages, { left, policy, fetchImages = true }) {
	let downloaded = 0;
	const resolved = [];
	for (const message of messages) {
		const parts = [];
		for (const part of message.parts) {
			if (part.type === "file") {
				parts.push(decodeInlineTextFile(part));
				continue;
			}
			if (part.type !== "image_url" && part.type !== "file_url") {
				parts.push(part);
				continue;
			}
			if (part.type === "image_url" && !fetchImages) {
				parts.push(part);
				continue;
			}
			const kind = part.type === "image_url" ? "图片" : "文件";
			if (downloaded >= MAX_REMOTE_ATTACHMENTS) {
				parts.push({ type: "text", text: `[${kind}：单次最多拉取 ${MAX_REMOTE_ATTACHMENTS} 个远程附件，已跳过]` });
				continue;
			}
			const budget = Math.min(ATTACHMENT_TIMEOUT, Math.floor(left() - RESERVE_SECONDS));
			if (budget < 1) {
				parts.push({ type: "text", text: `[${kind}：剩余时间不足，未能下载远程附件]` });
				continue;
			}
			downloaded++;
			try {
				const accept = part.type === "image_url" ? "image/*" : "*/*";
				const { bytes, contentType } = await downloadBinary(part.url, { timeout: budget, policy, accept, label: `下载远程${kind}` });
				const filename = part.filename || nameFromUrl(part.url);
				const mime = sniffMime(bytes, contentType, filename);
				if (mime.startsWith("image/")) {
					parts.push({ type: "image", mime, data: bytesToBase64(bytes) });
				} else if (part.type === "image_url") {
					parts.push({ type: "text", text: `[图片：远程地址返回了非图片内容（${mime}）]` });
				} else if (isTextMime(mime, filename)) {
					const { text, truncated } = bytesToUtf8(bytes, MAX_TEXT_FILE_CHARS);
					parts.push({ type: "text", text: formatTextFile(filename, text, truncated) });
				} else {
					parts.push({ type: "file", mime, data: bytesToBase64(bytes), filename });
				}
			} catch (error) {
				log.warn(`${kind}拉取失败：${error?.message ?? error}`);
				parts.push({ type: "text", text: `[${kind}：无法读取远程附件（${error?.message ?? error}）]` });
			}
		}
		resolved.push({ ...message, parts });
	}
	return resolved;
}

/**
 * 从最后一条用户消息中提取最多 MAX_FETCH_URLS 个去重后的可读网页链接（跳过媒体后缀与元数据地址）。
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @returns {string[]} 网页链接列表
 */
export function extractMessageUrls(messages) {
	const last = messages.findLast(m => m.role === "user");
	if (!last) return [];
	const urls = [];
	const seen = new Set();
	for (const part of last.parts) {
		if (part.type !== "text" || part.text.startsWith("[图片：") || part.text.startsWith("[文件：")) continue;
		for (const match of part.text.matchAll(URL_MATCH)) {
			const url = match[0].replace(TRAILING_PUNCT, "");
			if (!/^https?:\/\/[^/\s]+/i.test(url) || seen.has(url) || /^https?:\/\/169\.254\.169\.254(?:[:/]|$)/i.test(url) || MEDIA_EXT.test(url)) continue;
			seen.add(url);
			urls.push(url);
			if (urls.length >= MAX_FETCH_URLS) return urls;
		}
	}
	return urls;
}

/** 解码常见 HTML 实体与数字字符引用 */
function decodeEntities(text) {
	return text.replace(/&([a-z0-9#]+);/gi, (full, entity) => {
		const lower = entity.toLowerCase();
		if (Object.hasOwn(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower];
		if (lower.startsWith("#x")) {
			const code = Number.parseInt(lower.slice(2), 16);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
		}
		if (lower.startsWith("#")) {
			const code = Number.parseInt(lower.slice(1), 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
		}
		return full;
	});
}

/** 从 HTML 或纯文本响应里提取标题和干净的正文 */
export function extractWebContent(body, contentType = "") {
	const clipped = String(body ?? "").slice(0, MAX_HTML_CHARS);
	const mime = String(contentType ?? "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	const isHtml = !mime || mime === "text/html" || mime === "application/xhtml+xml" || /^\s*<!doctype\s+html|^\s*<html\b/i.test(clipped);
	if (!isHtml) {
		const text = clipped.replace(/\r\n?/g, "\n").trim();
		return { title: "", text: text.slice(0, MAX_WEB_CHARS), truncated: text.length > MAX_WEB_CHARS };
	}
	const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(clipped);
	const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim().slice(0, 120) : "";
	const cleaned = decodeEntities(
		clipped
			.replace(/<!--[\s\S]*?-->/g, " ")
			.replace(/<(script|style|noscript|svg|template|title)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
			.replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)\b[^>]*>/gi, "\n")
			.replace(/<[^>]+>/g, " "),
	)
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/[ \t]*\n[ \t]*/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return { title, text: cleaned.slice(0, MAX_WEB_CHARS), truncated: cleaned.length > MAX_WEB_CHARS };
}

/**
 * 客户端按需读取用户消息里提到的具体网页链接（当未启用带原生读网页能力的服务端工具时兜底使用）。
 * 严格受总时间预算与字符上限约束，单次不重试，失败静默跳过。
 * @param {string[]} urls 网页链接列表
 * @param {{left:()=>number,policy?:string}} options 时间预算与请求策略
 * @returns {Promise<{contextText:string,annotations:object[]}>} 拼接好的网页正文上下文与来源引用
 */
export async function fetchWebPages(urls, { left, policy }) {
	const sections = [];
	const annotations = [];
	for (const url of urls.slice(0, MAX_FETCH_URLS)) {
		const budget = Math.min(WEB_FETCH_TIMEOUT, Math.floor(left() - RESERVE_SECONDS));
		if (budget < 1) break;
		try {
			const response = await fetch({ url, method: "GET", headers: { Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.1", "User-Agent": USER_AGENT }, timeout: budget, ...(policy && { policy }) });
			if (response.status < 200 || response.status >= 300 || typeof response.body !== "string") continue;
			const contentType = headerOf(response.headers, "content-type");
			const mime = contentType.split(";")[0].trim().toLowerCase();
			if (mime && !isTextMime(mime)) continue;
			const { title, text, truncated } = extractWebContent(response.body, contentType);
			if (!text) continue;
			const label = title ? `${title} (${url})` : url;
			sections.push(`[网页内容：${label}]\n${text}${truncated ? "\n[网页内容过长，已截断]" : ""}`);
			annotations.push({ type: "url_citation", url_citation: { index: annotations.length, title: title || url, url } });
		} catch (error) {
			log.warn(`读取网页失败（${url}）：${failureText(error)}`);
		}
	}
	return { contextText: sections.join("\n\n"), annotations };
}
