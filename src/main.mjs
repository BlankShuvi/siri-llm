import { secondsLeft } from "./budget.mjs";
import { BLANK_REFINEMENTS, DEFAULT_REFINEMENTS, formatUserInfoCall, splitCompose, writingSystem } from "./compose.mjs";
import { PROMPT_SEARCH, defaultSystemPrompt, resolveConfig } from "./config.mjs";
import { FEATURE_NAMES, identifyFeature, isEnabled } from "./features.mjs";
import { headerOf } from "./headers.mjs";
import { IMAGE_TOOL, canEditImages, generateImage, publishImage, sourceImages } from "./image.mjs";
import { MAX_CITATIONS, SEARCH_TOOL, callModel, fileRejected, imageRejected, toolsRejected } from "./llm.mjs";
import { complete, log, setLogLevel } from "./log.mjs";
import { extractMessageUrls, fetchWebPages, resolveAttachments } from "./media.mjs";
import { notify } from "./notify.mjs";
import { APP, FIX_HINT, PARAMS } from "./platform.mjs";
import { ANTHROPIC_WEB_FETCH_TOOL, GEMINI_URL_TOOL } from "./providers.mjs";
import { recallConversation, rememberConversation } from "./session.mjs";
import { loadArgs } from "./settings.mjs";
import { IMAGE_GONE, SIRI_VISION_MODEL_ID, buildComposeBody, buildSiriBody, buildSiriImageBody, deriveSummary, describeShape, detectRequest, newSessionId, parseSiriRequest, sessionIdOf, stripImages, userText } from "./siri.mjs";
import { recordPass, recordRequest } from "./state.mjs";
import { buildStreamEnvelope, buildStreamForward, canStream, hostOf } from "./stream.mjs";
import { DEFAULT_VISION_PROMPT, noVisionText, visionSummary } from "./vision.mjs";

const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" };
/** 配置有问题、拿不到服务商网址时，continue_url 用千问官网 */
const FALLBACK_SITE = "https://m.qianwen.com/";
/** 总共允许的时间用掉大半之后，剩下不足这么多秒就不再发起新的请求（画图、重试），直接说明原因 */
const MIN_SECONDS = 5;

const reasonOf = error => error?.message ?? String(error);
/** 把几行字拼成一段，空的行去掉 */
const lines = (...parts) => parts.filter(Boolean).join("\n");
/** 请求失败时显示给用户的回答（显示在 Siri 的回答里，或写作工具的正文里）。hint 是原因后面补充的一行建议 */
const failure = (cfg, reason, hint = "") => ({ ok: false, kind: "text", text: lines("请求失败", `服务商：${cfg.label} · ${cfg.model}`, `原因：${reason}`, hint), error: reason });
/** 服务商拒绝图片或文件附件时的排错提示 */
const attachmentHint = error => (imageRejected(error) ? "提示：这个模型可能不能识图，请换一个能识图的模型。" : fileRejected(error) ? "提示：当前模型或接口不支持这类文件附件，可改用 Gemini、Claude 或 ChatGPT（Responses）。" : "");
/** 日志里怎么称呼这一类请求 */
const ACTION = { chat: "对话", compose: "创作", vision: "视觉" };

const PROMPT_VISION_DRAW = "用户明确要求修改、重绘当前照片或生成新图时，调用 generate_image 工具（基于当前照片修改时将 use_input_images 设为 true）。";

/**
 * 通知里能写的出错原因。通知可能显示在锁屏上，所以不写请求的内容：
 * JSON 解析错误的说明里会带上一段原文，只说「数据格式有误」；其余的截短。
 * @param {unknown} error 捕获到的错误
 * @returns {string} 一句话
 */
const safeReason = error => (error instanceof SyntaxError ? "数据格式有误" : reasonOf(error).slice(0, 80));

/** 这条请求没有用上你的模型、原样交给了千问：弹一条通知告诉你。 */
const notifyPassThrough = (subtitle, body) => notify("Siri 大模型", subtitle, body);

/**
 * 读出请求里的消息，并判断是 Siri 对话、视觉智能还是写作工具（含子任务与 client_tools）。
 * @param {string|object|undefined} raw `$request.body`
 * @param {Record<string, string>|undefined} headers `$request.headers`
 * @returns {object|null} 消息和请求元数据；不是预期的格式时返回 null
 */
function readRequest(raw, headers) {
	try {
		const body = typeof raw === "string" ? JSON.parse(raw) : raw;
		log.debug("Siri 请求结构：", JSON.stringify(describeShape(body)));
		const detected = detectRequest(body);
		const feature = identifyFeature(headerOf(headers, "user-agent"), body);
		// 只有 Siri 的话是语音转写出来的，才需要去掉「问千问」这类唤起说法；写作工具里是打字输入的要求，视觉智能是照片
		const messages = parseSiriRequest(body, { clean: feature === "chat" });
		return messages.length ? { messages, ...detected, feature } : null;
	} catch {
		return null;
	}
}

/** 识别可选扩展网页抓取工具（Gemini url_context / Anthropic web_fetch），被拒时优先剥离而不影响主搜索工具 */
const isOptionalWebFetchTool = tool => Boolean(tool && ("url_context" in tool || "urlContext" in tool || /^web_fetch/i.test(tool.type ?? "")));

/** 按当前配置与消息内容决定最终携带的服务端联网工具（Gemini / Claude 在消息出现 URL 时按需附带 url_context / web_fetch） */
function serverToolsFor(cfg, messages) {
	if (!cfg.serverTools?.length) return undefined;
	if (extractMessageUrls(messages).length === 0 || cfg.serverTools.some(isOptionalWebFetchTool)) return cfg.serverTools;
	if (cfg.format === "gemini") return [...cfg.serverTools, GEMINI_URL_TOOL];
	if (cfg.format === "anthropic" && !cfg.toolsExclusive) return [...cfg.serverTools, ANTHROPIC_WEB_FETCH_TOOL];
	return cfg.serverTools;
}

/** 合并两组来源卡片并按网址去重、顺序重排编号 */
function mergeAnnotations(first, second) {
	const out = [];
	const seen = new Set();
	for (const list of [first, second]) {
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (out.length >= MAX_CITATIONS) return out;
			const url = item?.url_citation?.url;
			if (!url || seen.has(url)) continue;
			seen.add(url);
			out.push({ type: "url_citation", url_citation: { index: out.length, title: item.url_citation.title || url, url } });
		}
	}
	return out;
}

/** 当未启用原生读网页服务端工具且用户消息里含 URL 时，按需客户端抓取正文拼入发给模型的临时副本（不污染持久会话） */
async function attachClientWebPages(input, { left, policy }) {
	const urls = extractMessageUrls(input);
	if (!urls.length) return { input, webAnnotations: [] };
	const { contextText, annotations } = await fetchWebPages(urls, { left, policy });
	if (!contextText) return { input, webAnnotations: [] };
	const lastUserIndex = input.findLastIndex(m => m.role === "user");
	if (lastUserIndex < 0) return { input, webAnnotations: annotations };
	const next = input.map((message, index) => (index === lastUserIndex ? { ...message, parts: [...message.parts, { type: "text", text: contextText }] } : message));
	log.info(`网页阅读：已抓取 ${annotations.length} 个链接正文`);
	return { input: next, webAnnotations: annotations };
}

/**
 * 请求模型。上游不接受工具时一级一级去掉再试：
 * 1) 先去掉可选读链接工具（url_context / web_fetch），保留主搜索与画图；
 * 2) 若同时带客户端工具和服务端联网工具，去掉联网只留客户端工具；
 * 3) 还被拒则全去掉，退回普通对话。
 */
async function askModel(cfg, input, { tools, serverTools, system }, left) {
	const steps = [{ tools, serverTools, note: "" }];
	const coreServer = serverTools?.filter(tool => !isOptionalWebFetchTool(tool));
	const hasOptionalWeb = Boolean(serverTools && coreServer.length > 0 && coreServer.length < serverTools.length);
	if (hasOptionalWeb) steps.push({ tools, serverTools: coreServer, optionalOnly: true, note: "上游不接受网页阅读扩展工具，保留主联网搜索重试" });
	if (tools && serverTools) steps.push({ tools, note: "上游不接受联网搜索工具，这次不联网（画图照常）" });
	if (tools || serverTools) steps.push({ note: "模型或中转不支持工具调用，改用普通对话（不能画图，也不能联网搜索）" });
	for (let index = 0; index < steps.length; index++) {
		const step = steps[index];
		try {
			return await callModel(cfg, input, { tools: step.tools, serverTools: step.serverTools, ...(system !== undefined && { system }), timeout: left() });
		} catch (error) {
			if (index === steps.length - 1 || !toolsRejected(error) || left() < MIN_SECONDS) throw error;
			// 错误未指向 url_context / web_fetch 时跳过仅剥离扩展读链接工具的步骤，避免多一次无效往返
			if (steps[index + 1]?.optionalOnly && !/url.?context|web.?fetch/i.test(error.message)) index++;
			if (index === steps.length - 1) throw error;
			log.warn(steps[index + 1].note);
		}
	}
}

/**
 * 模型决定要画图或改图后：请求画图接口，把图片存到本地，拿到给 Siri 的图片地址。
 */
async function drawImage(cfg, messages, call, replyText, left, preferInput = false) {
	const prompt = String(call.arguments?.prompt ?? "").trim() || userText(messages);
	const caption = String(call.arguments?.caption ?? "").trim() || replyText.trim() || prompt;
	const fail = reason => ({ ok: false, kind: "image", text: lines("画图失败", `绘图：${cfg.image.label} · ${cfg.image.model}`, `原因：${reason}`), error: reason });
	if (!prompt) return fail("模型没有给出画图的描述。");
	if (left() < MIN_SECONDS) return fail(`等待时间不够了，请在${PARAMS}里把 Timeout 调大一些。`);
	const hasLatestPhoto = Boolean(messages.at(-1)?.parts.some(part => part.type === "image"));
	const hasPrevGenerated = Boolean(messages.at(-2)?.role === "assistant" && messages.at(-2)?.parts.some(part => part.type === "image_ref"));
	const hasSessionPhoto = preferInput && messages.some(m => m.parts.some(part => part.type === "image" || part.type === "image_ref"));
	const useInput = call.arguments?.use_input_images === true || (call.arguments?.use_input_images !== false && (hasLatestPhoto || hasPrevGenerated || hasSessionPhoto) && canEditImages(cfg.image));
	let images = useInput ? sourceImages(messages) : [];
	if (images.length) log.info(`改图：附带原图 ${images.length} 张`);
	try {
		// 发出请求后即释放本地引用，避免旧图 base64 与新图解码/落盘重叠占满代理扩展内存
		const pending = generateImage(cfg.image, prompt, { timeout: left(), policy: cfg.policy, images });
		images = null;
		const bytes = await pending;
		return { ok: true, kind: "image", text: caption, image: { ...publishImage(bytes), prompt } };
	} catch (error) {
		return fail(reasonOf(error));
	}
}

/**
 * 统一的模型工具调度轮次（供 Siri 对话、视觉智能与写作工具共用）：
 * - 当客户端工具与服务端联网工具互斥时，首轮提供客户端工具 + 轻量 search_web 路由；
 * - 模型调用 generate_image 直接画图/改图，调用 RequestUserInfoTool 返回补全请求，调用 search_web 切服务端联网搜索；
 * - 未启用原生联网工具但用户提供 URL 时，自动通过客户端按需抓取网页正文并合并来源卡片。
 */
async function runModelTurn(cfg, messages, { input, system, searchSystem, canDraw = false, preferInput = false, extraTools = [], serverTools, allowClientWeb = true, left }) {
	const fail = reason => failure(cfg, reason);
	let preparedInput = input;
	let webAnnotations = [];
	if (allowClientWeb && !serverTools?.length) {
		({ input: preparedInput, webAnnotations } = await attachClientWebPages(input, { left, policy: cfg.policy }));
	}
	const hasClientTools = canDraw || extraTools.length > 0;
	const split = Boolean(cfg.toolsExclusive && hasClientTools && serverTools?.length);
	const clientTools = [...(canDraw ? [IMAGE_TOOL] : []), ...extraTools, ...(split ? [SEARCH_TOOL] : [])];

	let reply;
	try {
		reply = await askModel(cfg, preparedInput, { tools: clientTools.length ? clientTools : undefined, serverTools: split ? undefined : serverTools, system }, left);
	} catch (error) {
		return failure(cfg, reasonOf(error), attachmentHint(error));
	}
	const drawCall = canDraw ? reply.toolCalls.find(item => item.name === IMAGE_TOOL.name) : null;
	if (drawCall) return drawImage(cfg, messages, drawCall, reply.text, left, preferInput);
	const askUserCall = extraTools.length ? reply.toolCalls.find(item => item.name === "RequestUserInfoTool") : null;
	if (askUserCall) return { ok: true, kind: "user_info", call: askUserCall, text: reply.text };
	if (split && reply.toolCalls.some(item => item.name === SEARCH_TOOL.name)) {
		if (left() < MIN_SECONDS) return reply.text.trim() ? { ok: true, kind: "text", text: reply.text.trim() } : fail(`等待时间不够了，请在${PARAMS}里把 Timeout 调大一些。`);
		log.info("联网意图：本次改用服务端联网搜索");
		try {
			reply = await askModel(cfg, preparedInput, { serverTools, system: searchSystem }, left);
		} catch (error) {
			return failure(cfg, reasonOf(error), attachmentHint(error));
		}
	}
	const text = reply.text.trim();
	const annotations = mergeAnnotations(reply.annotations, webAnnotations);
	return text ? { ok: true, kind: "text", text, ...(annotations.length > 0 && { annotations }) } : fail("模型没有返回内容。");
}

/**
 * 处理写作工具（撰写、校对、改写、总结）：
 * - 「撰写」支持配图、联网搜索、URL 网页阅读以及 RequestUserInfoTool 补全提问；
 * - 「校对 / 改写 / 总结」按各自子任务提示词和 schema 精确输出，不误当撰写处理。
 */
async function compose(cfg, messages, started, request) {
	const left = () => secondsLeft(started, cfg.timeout);
	const input = cfg.vision ? messages : stripImages(messages);
	const isWrite = request.writingTask === "compose";
	const canDraw = Boolean(isWrite && cfg.image?.ok === true);
	const askUserTool = isWrite ? request.clientTools.find(tool => tool.name === "RequestUserInfoTool") : null;
	const serverTools = isWrite ? serverToolsFor(cfg, messages) : undefined;
	const split = Boolean(cfg.toolsExclusive && (canDraw || askUserTool) && serverTools?.length);
	const system = writingSystem(cfg.composePrompt, { task: request.writingTask, groupId: request.groupId, hasRefinements: request.hasRefinements, canSearch: split, hasAskUser: Boolean(askUserTool) });
	const searchSystem = writingSystem(cfg.composePrompt, { task: request.writingTask, groupId: request.groupId, hasRefinements: request.hasRefinements });

	const outcome = await runModelTurn(cfg, messages, { input, system, searchSystem, canDraw, extraTools: askUserTool ? [askUserTool] : [], serverTools, allowClientWeb: isWrite, left });
	if (!outcome.ok) return { ...outcome, refinements: BLANK_REFINEMENTS };
	if (outcome.kind === "image") return { ...outcome, refinements: DEFAULT_REFINEMENTS };
	if (outcome.kind === "user_info") {
		const { body, refinements } = formatUserInfoCall(outcome.call.arguments, outcome.text);
		return { ok: true, kind: "text", text: body, refinements };
	}
	if (!request.hasRefinements) return { ...outcome, refinements: [] };
	const { body, refinements } = splitCompose(outcome.text);
	return body ? { ...outcome, text: body, refinements } : { ...failure(cfg, "模型没有返回内容。"), refinements: BLANK_REFINEMENTS };
}

/**
 * 处理视觉智能（相机 / 截屏识图）：
 * - 模型不能识图时直接说明；
 * - 纯拍照识图保持单轮识图 + 联网搜索；
 * - 用户附带文字指令（首拍带话或追问）且已配置绘图时，同时开放 generate_image 支持直接改图/连续改图。
 */
async function see(cfg, messages, started) {
	if (!cfg.vision) return { ok: false, kind: "text", text: noVisionText(cfg), error: "当前模型不支持识图" };
	const left = () => secondsLeft(started, cfg.timeout);
	const hasTextPrompt = Boolean(messages.at(-1)?.parts.some(part => part.type === "text" && !part.text.startsWith("[图片：") && !part.text.startsWith("[文件：")));
	const canDraw = Boolean(cfg.image?.ok === true && hasTextPrompt);
	const serverTools = serverToolsFor(cfg, messages);
	const split = Boolean(cfg.toolsExclusive && canDraw && serverTools?.length);
	const isDefaultVision = cfg.visionPrompt === DEFAULT_VISION_PROMPT;
	const system = canDraw && isDefaultVision ? lines(cfg.visionPrompt, PROMPT_VISION_DRAW, split ? PROMPT_SEARCH : "") : cfg.visionPrompt;
	return runModelTurn(cfg, messages, { input: messages, system, searchSystem: cfg.visionPrompt, canDraw, preferInput: true, serverTools, allowClientWeb: hasTextPrompt, left });
}

/** 处理 Siri 普通对话（支持画图/改图、联网搜索、指定网页阅读与文档附件） */
async function converse(cfg, messages, started) {
	const left = () => secondsLeft(started, cfg.timeout);
	const input = cfg.vision ? messages : stripImages(messages);
	const canDraw = cfg.image?.ok === true;
	const serverTools = serverToolsFor(cfg, messages);
	const split = Boolean(cfg.toolsExclusive && canDraw && serverTools?.length);
	const isDefaultDrawPrompt = cfg.system === defaultSystemPrompt(true);
	const system = split && isDefaultDrawPrompt ? `${cfg.system}\n${PROMPT_SEARCH}` : undefined;
	const searchSystem = isDefaultDrawPrompt ? defaultSystemPrompt(false) : undefined;
	return runModelTurn(cfg, messages, { input, system, searchSystem, canDraw, serverTools, allowClientWeb: true, left });
}

/**
 * 这条请求属于哪段会话、前文是什么。追问发往 /v1/sessions/<会话号>/responses，请求里只有新的一句话，
 * 前文要从自己存的对话里取回来，接在新的话前面；第一次提问就新开一个会话号。
 */
function openSession(url, asked) {
	const id = sessionIdOf(url);
	if (!id) return { session: { id: newSessionId(), resumed: false }, messages: asked, hasHistory: false };
	// 请求里已经带着之前的回答，说明发来的就是完整的对话，不用再接
	const inline = asked.some(message => message.role === "assistant");
	const before = inline ? [] : recallConversation(id);
	const photos = before.flatMap(message => message.parts).filter(part => part.type === "image").length;
	if (before.length) log.info(`追问：带上前文 ${before.length} 条，照片 ${photos} 张`);
	else if (!inline) log.warn("追问：没找到这段对话的前文（已过期或没存下来），只按这一句回答");
	return { session: { id, resumed: true }, messages: [...before, ...asked], hasHistory: inline || before.length > 0 };
}

/**
 * 按请求种类把结果包成响应体：写作工具要 {body, refinements}（或子任务要求的单键 JSON，配图时用图片事件），
 * 视觉智能在文字回答时沿用 vqa model、改图时用画图事件，Siri 对话按文字或图片返回。
 */
function buildBody({ mode, feature, contentKey, hasRefinements, outcome, messages, continueUrl, session }) {
	if (mode === "compose") {
		if (outcome.ok && outcome.kind === "image") return buildSiriImageBody({ ...outcome.image, caption: outcome.text, contentKey, refinements: outcome.refinements ?? DEFAULT_REFINEMENTS, hasRefinements, continueUrl, session });
		return buildComposeBody({ text: outcome.text, refinements: outcome.refinements ?? BLANK_REFINEMENTS, contentKey, hasRefinements, continueUrl, session, annotations: outcome.annotations });
	}
	if (outcome.ok && outcome.kind === "image") {
		const summary = feature === "vision" ? visionSummary(outcome.text) : deriveSummary(messages);
		return buildSiriImageBody({ ...outcome.image, caption: outcome.text, summary, continueUrl, session });
	}
	if (feature === "vision") return buildSiriBody({ text: outcome.text, continueUrl, summary: visionSummary(outcome.text), model: SIRI_VISION_MODEL_ID, session, annotations: outcome.annotations });
	return buildSiriBody({ text: outcome.text, continueUrl, summary: deriveSummary(messages), session, annotations: outcome.annotations });
}

/**
 * http-request 脚本入口：拦下 Siri 发往千问的请求，改调你配置的模型，再按千问的格式把结果交给 Siri。
 * 任何环节出错都保证只调用一次 `$done`：看不懂的请求原样放行（同时弹一条通知），其余错误显示在 Siri 的回答里。
 */
export async function run() {
	let finished = false;
	const finish = payload => {
		if (finished) return;
		finished = true;
		complete(payload);
	};
	try {
		const args = loadArgs();
		setLogLevel(args.LogLevel);
		const request = readRequest(globalThis.$request?.body, globalThis.$request?.headers);
		if (!request) {
			log.warn("请求体不是预期的 Siri 格式，已原样放行");
			notifyPassThrough("请求格式看不懂，已交给千问", lines("这条请求不是预期的 Siri 对话，没有用你的模型。", "把日志等级调到 DEBUG 再问一次，日志里会有请求的结构。"));
			return finish({});
		}

		const { mode, contentKey, hasRefinements, feature } = request;
		if (!isEnabled(args, feature)) {
			log.info(`${FEATURE_NAMES[feature]}已在设置里关闭，原样放行`);
			recordPass(feature);
			return finish({});
		}
		const { session, messages: rawMessages, hasHistory } = openSession(globalThis.$request?.url, request.messages);
		const cfg = resolveConfig(args);
		const continueUrl = cfg.site || FALLBACK_SITE;
		const started = Date.now();
		if (cfg.ok && canStream(cfg) && !(feature === "vision" && !cfg.vision)) {
			const hasAttachments = rawMessages.some(m => m.parts.some(p => p.type === "file" || p.type === "image_url" || p.type === "file_url"));
			const streamMessages = hasAttachments ? await resolveAttachments(rawMessages, { left: () => secondsLeft(started, cfg.timeout), policy: cfg.policy, fetchImages: cfg.vision || Boolean(cfg.image?.ok && canEditImages(cfg.image)) }) : rawMessages;
			const envelope = buildStreamEnvelope({ cfg, feature, mode, contentKey, messages: streamMessages, session, hasHistory, continueUrl });
			recordRequest({ ok: true, kind: "text", feature, provider: cfg.provider, label: cfg.label, model: cfg.model, chars: 0, stream: true });
			log.info(`流式转发 ${ACTION[feature]} ${cfg.label} ${cfg.model} -> ${hostOf(cfg.stream.url)}`);
			return finish(buildStreamForward({ stream: cfg.stream, requestHeaders: globalThis.$request?.headers, envelope }));
		}
		let messages = rawMessages;
		let outcome;
		if (cfg.ok) {
			const left = () => secondsLeft(started, cfg.timeout);
			messages = await resolveAttachments(rawMessages, { left, policy: cfg.policy, fetchImages: cfg.vision || Boolean(cfg.image?.ok && canEditImages(cfg.image)) });
			outcome = await (mode === "compose" ? compose(cfg, messages, started, request) : feature === "vision" ? see(cfg, messages, started) : converse(cfg, messages, started));
		} else {
			outcome = { ok: false, kind: "text", text: lines("还没配置好", `原因：${cfg.error}`, `处理：${FIX_HINT}`), error: cfg.error };
		}
		const ms = Date.now() - started;
		recordRequest({ ok: outcome.ok, kind: outcome.kind, feature, provider: cfg.provider, label: cfg.label, model: cfg.model, ms, chars: outcome.text.length, error: outcome.error });
		log.info(`${outcome.kind === "image" ? "绘图" : ACTION[feature]} ${cfg.label ?? "-"} ${cfg.model ?? "-"} ${outcome.ok ? "成功" : `失败：${outcome.error}`} · ${ms} 毫秒 · ${outcome.text.length} 字`);

		if (outcome.ok) {
			// 模型看不见照片就不存：存了也用不上，还占着本地存储；生成图只存本地引用，供追问连续改图使用
			const talk = cfg.vision ? messages : stripImages(messages, IMAGE_GONE);
			const assistantParts = [{ type: "text", text: outcome.text }];
			if (outcome.kind === "image" && outcome.image?.id) assistantParts.push({ type: "image_ref", id: outcome.image.id, mime: outcome.image.mime });
			rememberConversation(session.id, [...talk, { role: "assistant", parts: assistantParts }]);
		}

		const body = buildBody({ mode, feature, contentKey, hasRefinements, outcome, messages, continueUrl, session });
		finish({ response: { status: 200, headers: SSE_HEADERS, body } });
	} catch (error) {
		log.error(reasonOf(error));
		// 已经交出响应之后才出的错，请求并没有放行，不用通知
		if (!finished) notifyPassThrough("脚本出错，请求已交给千问", lines(`原因：${safeReason(error)}`, `详细情况看 ${APP} 的日志。`));
		finish({});
	}
}
