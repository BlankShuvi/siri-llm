import { mimeByName, randomHex } from "./bytes.mjs";

/**
 * Siri（千问协议）的请求解析与响应事件生成。格式依据 2026-11-05 的真实抓包样本（对话、看图、画图）。
 *
 * 内部消息格式：{ role: "user"|"assistant", parts: ({type:"text",text} | {type:"image",mime,data} | {type:"image_url",url} | {type:"file",mime,data,filename} | {type:"file_url",url,mime,filename})[] }
 */

/** 响应里的 model 字段：沿用真实服务端的值（已知客户端能正常处理），真正用的模型记录在面板里 */
export const SIRI_MODEL_ID = "qwenapp-apple-tqa";
/** 画图响应结束时，真实服务端把 model 换成了画图模型的名字 */
export const SIRI_IMAGE_MODEL_ID = "zaodian";
/** 视觉智能（相机识图）的响应结束时，真实服务端把 model 换成了识图模型的名字 */
export const SIRI_VISION_MODEL_ID = "qwenapp-apple-vqa-siri";

/** 图片被剥掉时替换成的说明，系统提示里要求模型据此如实回答 */
export const IMAGE_NOTICE = "[图片：当前模型不支持识图，看不到图片内容]";
/** 追问时带上的前文里，之前发过的图片不再保留，换成这句说明 */
export const IMAGE_GONE = "[图片：之前发送过一张图片，现在没有保留]";
/** 追问时带上的前文里，之前发过的文件不再保留，换成这句说明 */
export const FILE_GONE = "[文件：之前发送过一个文件，现在没有保留]";

/** 真实抓包里 WritingTools 只传 { name: "RequestUserInfoTool", strict: true }，不带参数定义；由脚本补全默认 schema */
const REQUEST_USER_INFO_DEFAULTS = {
	description: "当用户要求起草内容但缺少关键必填信息、确实无法合理补全时调用，向用户提出简短补充问题，并给出最多 3 个可直接点选的快捷选项。常规可按常理补全的场景不要调用，直接写出完整成品。",
	parameters: {
		type: "object",
		properties: {
			question: { type: "string", description: "用用户的语言提出一句简短明确的补充问题" },
			missing_fields: { type: "array", items: { type: "string" }, description: "缺少的关键信息项（可选）" },
			options: { type: "array", items: { type: "string" }, description: "最多 3 个可供用户直接点选的简短补充选项，每项不超过 15 字" },
		},
		required: ["question"],
	},
};

/** 从请求体里的 client_tools / tools 提取客户端声明的函数工具（如 RequestUserInfoTool） */
function extractClientTools(body) {
	const raw = Array.isArray(body?.client_tools) ? body.client_tools : Array.isArray(body?.tools) ? body.tools : [];
	const out = [];
	for (const entry of raw) {
		const fn = entry?.type === "function" && entry.function ? entry.function : entry;
		if (typeof fn?.name !== "string" || !fn.name.trim()) continue;
		const name = fn.name.trim();
		const fallback = name === "RequestUserInfoTool" ? REQUEST_USER_INFO_DEFAULTS : null;
		const hasParams = fn.parameters && typeof fn.parameters === "object" && Object.keys(fn.parameters).length > 0;
		out.push({
			name,
			description: typeof fn.description === "string" && fn.description.trim() ? fn.description : (fallback?.description ?? ""),
			parameters: hasParams ? fn.parameters : (fallback?.parameters ?? { type: "object", properties: {} }),
		});
	}
	return out;
}

/** 写作工具子任务规则表（顺序优先具体子任务，兜底撰写） */
const WRITING_TASK_RULES = [
	["proofread", /proofread/i],
	["rewrite", /rewrite|tone|friendly|professional|concise/i],
	["summarize", /summar|key.?point|list|table/i],
	["compose", /^compose/i],
];

/**
 * 判断请求是哪一种。Siri 的对话和 iOS 写作工具（撰写、校对、改写、总结）发到同一个地址，区别在于要求的返回格式与 group id：
 * Siri 要的正文放在 content 里；写作工具「撰写」要的正文放在 body 里，还要三条修改建议（refinements）；
 * 其他写作子任务（proofread / rewrite / summarize）按 group id 和 json_schema 适配对应提示词与输出结构。
 * @param {object} body 请求体 JSON
 * @returns {{mode:"chat"|"compose",contentKey:string,writingTask:"chat"|"compose"|"proofread"|"rewrite"|"summarize",groupId:string,hasRefinements:boolean,clientTools:{name:string,description:string,parameters:object}[]}} 请求类型与协议信息
 */
export function detectRequest(body) {
	const key = body?.response_format?.json_schema?.content_property;
	const schema = body?.response_format?.json_schema?.schema;
	const groupId = String(body?.configuration?.response_configuration_group_id ?? "");
	const matchedTask = WRITING_TASK_RULES.find(([, pattern]) => pattern.test(groupId))?.[0];
	const compose = Boolean(matchedTask) || (typeof key === "string" && key !== "" && key !== "content");
	const writingTask = compose ? (matchedTask ?? "compose") : "chat";
	const props = schema?.properties && typeof schema.properties === "object" ? schema.properties : null;
	const hasRefinements = compose ? (props ? "refinements" in props : writingTask === "compose") : false;
	return {
		mode: compose ? "compose" : "chat",
		contentKey: typeof key === "string" && key ? key : compose ? "body" : "content",
		writingTask,
		groupId,
		hasRefinements,
		clientTools: extractClientTools(body),
	};
}

/**
 * 客户端带回来的「之前的回答」可能是我们返回过的 JSON（{"content":…,"suggestions":…} 或 {"body":…,"refinements":…}）。
 * 把它还原成正文：模型看到一团 JSON，续写时也会输出 JSON，再被我们包一层，就显示成 JSON 原文了。
 * 只有形状完全对得上的才还原，其余（包括用户让模型写 JSON 的回答）原样保留。
 * @param {string} text 之前的回答
 * @returns {string} 正文；不是我们返回过的 JSON 时原样返回
 */
function unwrapReply(text) {
	if (!text.trimStart().startsWith("{")) return text;
	try {
		const json = JSON.parse(text);
		const ours = typeof json?.body === "string" ? Array.isArray(json.refinements) : typeof json?.content === "string" && (Array.isArray(json.suggestions) || typeof json.summary === "string");
		return ours ? (json.body ?? json.content) : text;
	} catch {
		return text;
	}
}

/**
 * 用户是靠说「问千问」「让千问……」才唤起这个入口的，这些话连同「嘿 Siri」会被原样转写进请求。
 * 对你自己的模型来说它们只是噪音，还会让模型以为是要它去向千问提问，所以发给模型之前先去掉开头的这一部分。
 * 中文放在字符串里再拼成正则：打包时字符串里的中文会被转义成纯 ASCII，写在正则字面量里则不会。
 */
const WAKE = /* @__PURE__ */ new RegExp("^\\s*(?:嘿|hey|hi)\\s*siri[,，、\\s]*", "i");
/** 「帮我问千问」「让千问」「请千问」「用千问」：[帮我] + 动词 + 千问，后面可以跟「一下」「吧」和标点 */
const ROUTE_VERB = /* @__PURE__ */ new RegExp(
	"^(?:帮我|帮忙|麻烦|请|替我|给我|你)?(?:去|来)?(?:问问|问一下|问下|问|请教|询问|告诉|让|叫|请|用|找|跟|对)\\s*(?:通义千问|千问|Qwen)(?:大模型)?(?:一下|下|吧|呀|啊)?[,，、:：\\s]*(?:帮我|给我|替我|来|去)?\\s*",
	"i",
);
/** 「千问，……」「千问帮我……」：把千问当称呼放在开头 */
const ROUTE_NAME = /* @__PURE__ */ new RegExp("^(?:通义千问|千问|Qwen)(?:大模型)?(?:[,，、:：]\\s*|(?:帮我|帮忙|给我|替我)\\s*[,，、:：]?\\s*)", "i");

/**
 * 去掉一句话开头的「嘿 Siri」和「问千问」「让千问」这类唤起说法，只留下真正要问的内容。
 * 只处理开头；「千问是什么」「介绍一下千问」这种把千问当话题的句子不会被改动；去掉之后什么都不剩时保持原样。
 * @param {string} text 转写出来的用户原话
 * @returns {string} 清理后的话
 */
export function cleanSpeech(text) {
	const noWake = text.replace(WAKE, "").trimStart();
	const route = ROUTE_VERB.exec(noWake) ?? ROUTE_NAME.exec(noWake);
	return (route ? noWake.slice(route[0].length) : noWake).trim() || noWake.trim() || text.trim();
}

/**
 * 解析 data URL 形式的图片或文件。
 * @param {string} url `data:<mime>;base64,...`
 * @param {string} [filename] 可选文件名
 * @returns {{type:"image"|"file",mime:string,data:string,filename?:string}|null} 不是 base64 data URL 时返回 null
 */
function parseDataUrl(url, filename = "") {
	const match = /^data:([^;,]+)(?:;[^;,]*)*;base64,([\s\S]*)$/.exec(url);
	if (!match) return null;
	const mime = match[1].trim().toLowerCase();
	if (mime.startsWith("image/")) return { type: "image", mime, data: match[2] };
	return { type: "file", mime, data: match[2], filename };
}

const firstText = (...values) => values.find(v => typeof v === "string" && v.trim())?.trim() ?? "";
const FILE_TYPES = /* @__PURE__ */ new Set(["file", "input_file", "document", "file_url", "file_data"]);
const HTTP_URL = /^https?:\/\/\S+$/i;

/** 解析文件/文档类型的 content part 或顶层 input item（兼容 file / input_file / document / file_url / file_data） */
function parseFilePart(part) {
	const box = part.file && typeof part.file === "object" ? part.file : part.document && typeof part.document === "object" ? part.document : part.source && typeof part.source === "object" ? part.source : part.file_data && typeof part.file_data === "object" ? part.file_data : part;
	const src = box.source && typeof box.source === "object" ? box.source : box;
	const filename = firstText(box.filename, box.file_name, box.name, box.title, part.filename, part.file_name, part.name, part.title);
	const rawData = firstText(src.file_data, src.data, box.file_data, box.data, typeof part.file_data === "string" ? part.file_data : "", typeof part.data === "string" ? part.data : "");
	const rawUrl = firstText(src.file_url, src.url, box.file_url, box.url, part.file_url, part.url);
	const rawMime = firstText(src.media_type, src.mime_type, src.mime, box.media_type, box.mime_type, box.mime, part.media_type, part.mime_type).toLowerCase();
	const fileId = firstText(src.file_id, box.file_id, part.file_id);

	if (src.type === "text" && rawData) return { type: "text", text: `[文件：${filename || "附件"}]\n${rawData}` };
	const inline = (rawData && parseDataUrl(rawData, filename)) || (rawUrl && parseDataUrl(rawUrl, filename));
	if (inline) return inline;
	if (rawData) {
		const mime = rawMime || mimeByName(filename) || "application/octet-stream";
		return mime.startsWith("image/") ? { type: "image", mime, data: rawData } : { type: "file", mime, data: rawData, filename };
	}
	if (HTTP_URL.test(rawUrl)) return { type: "file_url", url: rawUrl, mime: rawMime || mimeByName(filename), filename };
	if (fileId) return { type: "text", text: `[文件：${filename || fileId}（仅包含服务端文件编号，当前脚本无法读取文件内容）]` };
	return null;
}

/**
 * 把请求体里的 input 转成内部消息（支持文字、内联与远程图片、PDF/纯文本/远程文件附件及工具回传结果）。
 * 用户说的话会先去掉「嘿 Siri」和「问千问」这类唤起说法（见 cleanSpeech）；之前的回答如果是我们返回过的 JSON，还原成正文（见 unwrapReply）。
 * @param {object} body 请求体 JSON
 * @param {{clean?:boolean}} [options] clean 为 false 时不清理用户的话（写作工具里是打字输入的要求，不是语音）
 * @returns {{role:string,parts:object[]}[]} 没有有效内容的消息会被丢掉
 */
export function parseSiriRequest(body, { clean = true } = {}) {
	const messages = [];
	const pushUserPart = part => {
		if (!part) return;
		if (messages.at(-1)?.role === "user") messages.at(-1).parts.push(part);
		else messages.push({ role: "user", parts: [part] });
	};
	for (const item of Array.isArray(body?.input) ? body.input : []) {
		if (item?.type === "function_call_output" || item?.type === "tool_result") {
			const out = typeof item.output === "string" ? item.output : typeof item.content === "string" ? item.content : "";
			if (out.trim()) pushUserPart({ type: "text", text: out.trim() });
			continue;
		}
		if (FILE_TYPES.has(item?.type)) {
			pushUserPart(parseFilePart(item));
			continue;
		}
		if (item?.type !== "message" || !item.message) continue;
		const { role, content } = item.message;
		const parts = [];
		for (const part of typeof content === "string" ? [{ text: content }] : Array.isArray(content) ? content : []) {
			if (part?.type === "image_url" || part?.type === "input_image") {
				const url = typeof part.image_url === "string" ? part.image_url : (part.image_url?.url ?? part.url ?? "");
				const parsed = typeof url === "string" ? parseDataUrl(url.trim()) : null;
				if (parsed) parts.push(parsed);
				else if (typeof url === "string" && HTTP_URL.test(url.trim())) parts.push({ type: "image_url", url: url.trim() });
			} else if (FILE_TYPES.has(part?.type)) {
				const parsed = parseFilePart(part);
				if (parsed) parts.push(parsed);
			} else if (typeof part?.text === "string" && part.text.trim()) {
				const value = role === "assistant" ? unwrapReply(part.text) : clean ? cleanSpeech(part.text) : part.text;
				if (value.trim()) parts.push({ type: "text", text: value });
			}
		}
		if (parts.length) messages.push({ role: role === "assistant" ? "assistant" : "user", parts });
	}
	return messages;
}

/**
 * 把所有图片换成文字说明（给不支持识图的模型用）。
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @param {string} [notice] 替换成的说明（默认是「模型不支持识图」）
 * @returns {{role:string,parts:object[]}[]} 新数组，不修改入参
 */
export function stripImages(messages, notice = IMAGE_NOTICE) {
	return messages.map(m => ({ ...m, parts: m.parts.map(p => (p.type === "image" || p.type === "image_url" ? { type: "text", text: notice } : p)) }));
}

/**
 * 追问发往 /v1/sessions/<会话号>/responses，会话号就是上一次响应里给出的那个。
 * @param {string|undefined} url 请求地址
 * @returns {string} 会话号；第一次提问（地址里没有会话号）时为空字符串
 */
export function sessionIdOf(url) {
	return /\/v1\/sessions\/([^/?#]+)\/responses(?:[?#]|$)/.exec(String(url ?? ""))?.[1] ?? "";
}

/**
 * 取最后一条用户消息里的第一行文字，去掉「嘿 Siri」和「问千问」这类唤起说法。
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @returns {string} 用户说的话；没有时为空字符串
 */
export function userText(messages) {
	const last = messages.findLast(m => m.role === "user");
	const spoken = last?.parts.find(p => p.type === "text" && !p.text.startsWith("[图片："))?.text ?? "";
	return (spoken && cleanSpeech(spoken))
		.split("\n")[0]
		.trim();
}

/**
 * 从最后一条用户消息里取一个短标题，作为 Siri 响应里的 summary。
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @returns {string} 最多 20 个字符
 */
export function deriveSummary(messages) {
	return Array.from(userText(messages)).slice(0, 20).join("") || "对话";
}

/**
 * 把请求体压缩成只看结构的样子（长文本折叠），用于 DEBUG 日志，方便对照追问等新格式。
 * @param {unknown} value 任意 JSON 值
 * @returns {unknown} 结构相同、长字符串被折叠的副本
 */
export function describeShape(value) {
	if (typeof value === "string") return value.length > 24 ? `${value.slice(0, 12)}…<长度 ${value.length}>` : value;
	if (Array.isArray(value)) return value.map(describeShape);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, describeShape(v)]));
	return value;
}

/**
 * 按字符（而不是 UTF-16 码元）切分文本，避免把表情符号切成两半。
 * @param {string} text 文本
 * @param {number} size 每段最多多少个字符
 * @returns {string[]} 文本片段
 */
export function splitText(text, size) {
	const chars = Array.from(text);
	const chunks = [];
	for (let i = 0; i < chars.length; i += size) chunks.push(chars.slice(i, i + size).join(""));
	return chunks;
}

const E = {
	sessionCreated: "session.created",
	responseCreated: "session.response.created",
	choiceAdded: "session.response.choices[].added",
	itemAdded: "session.response.choices[].items[].added",
	contentAdded: "session.response.choices[].items[].message.content[].added",
	delta: "session.response.choices[].items[].message.content[].text.value.delta",
	valueDone: "session.response.choices[].items[].message.content[].text.value.done",
	annotationAdded: "session.response.choices[].items[].message.content[].text.annotations[].added",
	contentDone: "session.response.choices[].items[].message.content[].done",
	itemDone: "session.response.choices[].items[].done",
	choiceCompleted: "session.response.choices[].completed",
	choiceDone: "session.response.choices[].done",
	responseDone: "session.response.done",
	imageInProgress: "session.response.choices[].items[].image_generator_call.in_progress",
	imagePrompt: "session.response.choices[].items[].image_generator_call.prompt.done",
	imageGenerating: "session.response.choices[].items[].image_generator_call.generating",
	imageAdded: "session.response.choices[].items[].image_generator_call.images[].added",
	imageCompleted: "session.response.choices[].items[].image_generator_call.completed",
};

/**
 * 序列化一个 SSE 事件帧。载荷按真实格式双重包装：{"<事件名>": 载荷, "type": "<事件名>"}。
 * @param {string} name 事件名
 * @param {object} payload 载荷
 * @returns {string} 以空行结尾的 SSE 文本
 */
const frame = (name, payload) => `event: ${name}\ndata: ${JSON.stringify({ [name]: payload, type: name })}\n\n`;

/** JSON 字符串内部的转义（不含两端引号）；逐块转义再拼接，结果与整体转义等价 */
const escapeInner = text => JSON.stringify(text).slice(1, -1);

/** 生成 UUID v4 样式的 ID。Surge 的脚本环境没有可靠的 crypto.randomUUID，这里只是标识符，不涉及安全 */
const randomUUID = () => `${randomHex(8)}-${randomHex(4)}-4${randomHex(3)}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${randomHex(3)}-${randomHex(12)}`;

const text = (value, annotations = []) => ({ text: { annotations, value }, type: "text" });
const messageItem = content => ({ type: "message", message: { role: "assistant", content } });

/**
 * 新会话的编号，样子和千问真实的一样。
 * @param {() => string} [uuid] 生成 UUID 的函数（供测试注入）
 * @returns {string} sess_ 加 UUID
 */
export const newSessionId = (uuid = randomUUID) => `sess_${uuid()}`;

/**
 * 所有响应共用的外壳：开头的会话 / 响应 / choice 三个事件，和结尾的 completed / done 三个事件。
 * 追问是在已有的会话里再发一次响应：会话早就建好了，开头不再发 session.created。
 * @param {{continueUrl:string,now:()=>number,uuid:()=>string,session?:{id:string,resumed:boolean}}} options 继续对话的网址，可注入的时间 / ID 函数，以及会话（不给就新建一个）
 * @returns {{opening:()=>string,closing:(output:object[],model:string)=>string}} 开头和结尾的 SSE 文本
 */
export function createSiriEnvelope({ continueUrl, now = () => Math.floor(Date.now() / 1000), uuid = randomUUID, session }) {
	const sessionId = session?.id ?? newSessionId(uuid);
	const responseId = `resp_${uuid().replaceAll("-", "")}`;
	const choiceId = `choice_${uuid()}`;
	const createdAt = now();
	const created = () =>
		frame(E.sessionCreated, {
			expires_at: createdAt + 600,
			expires_after: { seconds: 600, anchor: "last_active_at" },
			last_active_at: createdAt,
			created_at: createdAt,
			id: sessionId,
			object: "session",
		});
	return {
		sessionId,
		responseId,
		choiceId,
		opening: () =>
			(session?.resumed ? "" : created()) +
			frame(E.responseCreated, { notices: [], session_id: sessionId, created_at: createdAt, model: SIRI_MODEL_ID, id: responseId, choices: [], object: "session.response" }) +
			frame(E.choiceAdded, { index: 0, choice: { output: [], id: choiceId, continue_url: continueUrl, status: "incomplete" } }),
		closing: (output, model) => {
			const completed = { output, moderation: [], id: choiceId, continue_url: continueUrl, status: "completed" };
			return (
				frame(E.choiceCompleted, { index: 0, choice: completed }) +
				frame(E.choiceDone, { index: 0, choice: completed }) +
				frame(E.responseDone, { notices: [], session_id: sessionId, created_at: now(), model, id: responseId, choices: [completed], object: "session.response" })
			);
		},
	};
}

/**
 * 创建一次文字回答的事件生成器。
 * 正文以「JSON 文本的片段」形式流出：全部 delta 拼起来是 {"content":"…","suggestions":["","",""],"summary":"…"}。
 * 写作工具要的是 {"body":"…","refinements":[…]}：用 contentKey 换掉放正文的键，用 rest 换掉正文之后的其余成员。
 * 支持两种模式：一次性传入 summary / rest / annotations，或在流式结束时通过 finish({ summary, rest, annotations, model }) 补齐。
 * @param {{continueUrl?:string,summary?:string,contentKey?:string,rest?:string,model?:string,session?:{id:string,resumed:boolean},annotations?:object[],shell?:ReturnType<typeof createSiriEnvelope>,now?:()=>number,uuid?:()=>string}} options 参数
 * @returns {{start:(options?:{opened?:boolean})=>string,delta:(text:string)=>string,finish:(final?:{summary?:string,rest?:string,annotations?:object[],model?:string})=>string}} 每个方法返回要写出的 SSE 文本
 */
export function createSiriResponse({ continueUrl, summary, contentKey = "content", rest, model = SIRI_MODEL_ID, session, annotations = [], shell: sharedShell, now = () => Math.floor(Date.now() / 1000), uuid = randomUUID }) {
	const shell = sharedShell ?? createSiriEnvelope({ continueUrl, now, uuid, session });
	const head = `{${JSON.stringify(contentKey)}:"`;
	const membersOf = (s, r) => r ?? `, "suggestions":["", "", ""], "summary": ${JSON.stringify(s)}`;
	const defaultCites = Array.isArray(annotations) ? annotations : [];
	let full = "";
	let started = false;
	const deltaFrame = fragment => {
		full += fragment;
		return frame(E.delta, { item_index: 0, choice_index: 0, content_index: 0, delta: fragment });
	};

	return {
		/** 开头事件（未提前发过外壳时含会话、响应、choice；再发 item、空内容） */
		start: ({ opened = false } = {}) => (opened ? "" : shell.opening()) + frame(E.itemAdded, { choice_index: 0, item: messageItem([]), index: 0 }) + frame(E.contentAdded, { item_index: 0, choice_index: 0, index: 0, content: text("") }),
		/** 一段模型输出文本 → 一个 delta 事件 */
		delta(chunk) {
			const prefix = started ? "" : head;
			started = true;
			return deltaFrame(prefix + escapeInner(chunk));
		},
		/** 补上 JSON 结尾，发出联网引用事件（若有），再依次发出各层 done / completed 事件 */
		finish(final = {}) {
			const tailMembers = membersOf(final.summary !== undefined ? final.summary : summary, final.rest !== undefined ? final.rest : rest);
			const cites = Array.isArray(final.annotations) ? final.annotations : defaultCites;
			const finalModel = final.model ?? model;
			const tail = `${started ? "" : head}"${tailMembers}}`;
			started = true;
			const tailFrame = deltaFrame(tail);
			const citationFrames = cites.map((annotation, index) => frame(E.annotationAdded, { annotation, item_index: 0, choice_index: 0, content_index: 0, index })).join("");
			const content = text(full, cites);
			const message = messageItem([content]);
			return (
				tailFrame +
				frame(E.valueDone, { item_index: 0, choice_index: 0, content_index: 0, value: full }) +
				citationFrames +
				frame(E.contentDone, { item_index: 0, choice_index: 0, index: 0, content }) +
				frame(E.itemDone, { choice_index: 0, item: message, index: 0 }) +
				shell.closing([message], finalModel)
			);
		},
	};
}

/**
 * 一次性生成完整的文字响应体（Surge 的脚本只能一次返回整个响应，不能边生成边发）。
 * @param {{text:string,continueUrl:string,summary:string,model?:string,session?:{id:string,resumed:boolean},annotations?:object[],chunkSize?:number}} options 回答文本等参数
 * @returns {string} 完整的 SSE 文本
 */
export function buildSiriBody({ text: answer, continueUrl, summary, model, session, annotations, chunkSize = 40 }) {
	const siri = createSiriResponse({ continueUrl, summary, model, session, annotations });
	return siri.start() + splitText(answer, chunkSize).map(chunk => siri.delta(chunk)).join("") + siri.finish();
}

/**
 * 生成写作工具（撰写、校对、改写、总结）的响应体：事件和文字回答完全一样。
 * 撰写模式输出 {"body":"正文","refinements":["建议","建议","建议"]}；其他不需要 refinements 的写作子模式仅输出 {[contentKey]:"正文"}。
 * @param {{text:string,refinements?:string[],continueUrl:string,contentKey?:string,hasRefinements?:boolean,session?:{id:string,resumed:boolean},annotations?:object[],chunkSize?:number}} options
 *   text 是正文；refinements 是修改建议（hasRefinements 为 true 时附带）；contentKey 是请求要求的放正文的键（默认 body）；annotations 是联网引用卡片数组
 * @returns {string} 完整的 SSE 文本
 */
export function buildComposeBody({ text: body, refinements = [], continueUrl, contentKey = "body", hasRefinements = true, session, annotations, chunkSize = 40 }) {
	const rest = hasRefinements ? `, "refinements":[${refinements.map(item => JSON.stringify(item)).join(", ")}]` : "";
	const siri = createSiriResponse({ continueUrl, contentKey, rest, session, annotations });
	return siri.start() + splitText(body, chunkSize).map(chunk => siri.delta(chunk)).join("") + siri.finish();
}

/**
 * 创建一次画图回答的流式事件生成器：可先发出排队 / 生成中进度事件，画完再发图片与说明文字。
 * @param {{continueUrl?:string,session?:{id:string,resumed:boolean},shell?:ReturnType<typeof createSiriEnvelope>,now?:()=>number,uuid?:()=>string}} options 参数
 * @returns {{start:()=>string,progress:(prompt:string)=>string,finish:(result:{url:string,width:number,height:number,prompt:string,caption:string,summary:string})=>string}} 事件生成方法
 */
export function createSiriImageResponse({ continueUrl, session, shell: sharedShell, now = () => Math.floor(Date.now() / 1000), uuid = randomUUID }) {
	const shell = sharedShell ?? createSiriEnvelope({ continueUrl, now, uuid, session });
	const call = (status, fields) => ({ type: "image_generator_call", image_generator_call: { ...fields, status } });
	return {
		start: () => shell.opening(),
		progress: prompt =>
			frame(E.itemAdded, { choice_index: 0, item: call("completed", { images: [], prompt: "" }), index: 0 }) +
			frame(E.imageInProgress, { item_index: 0, choice_index: 0, item: call("in_progress", { images: [], prompt: "" }) }) +
			frame(E.imagePrompt, { item_index: 0, choice_index: 0, prompt }) +
			frame(E.imageGenerating, { item_index: 0, choice_index: 0, item: call("generating", { images: [], prompt }) }),
		finish({ url, width, height, prompt, caption, summary, contentKey, refinements, hasRefinements = true }) {
			const finished = call("completed", { tool_name: "image_generator", images: [{ url }], prompt });
			const image = { type: "image_generator_image", image_generator_image: { width, prompt, url, height } };
			const payload = contentKey ? (hasRefinements ? { [contentKey]: caption, refinements: refinements ?? ["", "", ""] } : { [contentKey]: caption }) : { content: caption, suggestions: ["", "", ""], summary };
			const json = JSON.stringify(payload);
			const message = messageItem([image, text(json)]);
			return (
				frame(E.imageAdded, { item_index: 0, image: { url }, choice_index: 0, index: 0 }) +
				frame(E.imageCompleted, { item_index: 0, choice_index: 0, item: finished }) +
				frame(E.itemDone, { choice_index: 0, item: finished, index: 0 }) +
				frame(E.itemAdded, { choice_index: 0, item: messageItem([]), index: 1 }) +
				frame(E.contentAdded, { item_index: 1, choice_index: 0, index: 0, content: image }) +
				frame(E.contentDone, { item_index: 1, choice_index: 0, index: 0, content: image }) +
				frame(E.contentAdded, { item_index: 1, choice_index: 0, index: 1, content: text("") }) +
				frame(E.delta, { item_index: 1, choice_index: 0, content_index: 1, delta: json }) +
				frame(E.valueDone, { item_index: 1, choice_index: 0, content_index: 1, value: json }) +
				frame(E.contentDone, { item_index: 1, choice_index: 0, index: 1, content: text(json) }) +
				frame(E.itemDone, { choice_index: 0, item: message, index: 1 }) +
				shell.closing([finished, message], SIRI_IMAGE_MODEL_ID)
			);
		},
	};
}

/**
 * 生成画图响应体：第一个 item 是 image_generator_call（排队 → 生成 → 完成的一串事件），
 * 第二个 item 是 assistant 消息，里面先是图片，再是一段文字说明。
 * 支持传入 contentKey / refinements / hasRefinements 以适配写作工具「撰写」内联配图。
 * @param {{url:string,width:number,height:number,prompt:string,caption:string,summary?:string,continueUrl:string,contentKey?:string,refinements?:string[],hasRefinements?:boolean,session?:{id:string,resumed:boolean},now?:()=>number,uuid?:()=>string}} options
 *   url 是图片地址；prompt 是画图用的描述；caption 是显示在图片下面的文字
 * @returns {string} 完整的 SSE 文本
 */
export function buildSiriImageBody({ url, width, height, prompt, caption, summary, continueUrl, contentKey, refinements, hasRefinements = true, session, now = () => Math.floor(Date.now() / 1000), uuid = randomUUID }) {
	const image = createSiriImageResponse({ continueUrl, session, now, uuid });
	return image.start() + image.progress(prompt) + image.finish({ url, width, height, prompt, caption, summary, contentKey, refinements, hasRefinements });
}
