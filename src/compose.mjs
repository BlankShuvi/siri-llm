/**
 * 创作（iOS 写作工具里的「撰写」）：提示词、输出格式、把模型的回答拆成「正文 + 修改建议」。
 *
 * 写作工具发来的请求和 Siri 发到同一个地址，区别是要求的返回格式：
 * {"body": "正文", "refinements": ["修改建议", "修改建议", "修改建议"]}。
 * 模型只管按约定的格式写出「正文 + 三条建议」，拆分和包装由脚本负责。
 */

/** 内置的创作提示词。可以用模块参数 ComposePrompt 或设置面板换成自己的 */
export const DEFAULT_COMPOSE_PROMPT = [
	"你是写作助手，帮用户写文字、改文字。用户会说想写什么，或者给出一段文字并说明怎么改。",
	"直接给出完整的成品，不要寒暄，不要解释你做了什么，不要在前后加说明。",
	"用户用什么语言提要求，就用什么语言写；用户指定了语言的除外。",
	"信息不够时按常理补全；确实要用户自己填的地方，用【】标出来，不要反问。",
	"用户要求修改之前写的内容时，输出修改后的完整全文，不要只给改动的部分。",
	"需要写日期、星期时，以系统提示最后给出的「当前时间」为准。",
	"用纯文本写，不要使用 Markdown 的标题和加粗，需要列表时用数字或短横线开头，除非用户明确要求；不要使用 emoji。",
].join("\n");

/**
 * 输出格式的要求。不管提示词是不是自定义的，都会附在后面：脚本靠这个格式拆分模型的回答，所以不能让用户改掉。
 * 分隔行用 @@@，因为它几乎不会出现在正文里。
 */
const FORMAT =
	"回答的格式：先写正文；正文写完后，另起一行只写 @@@，再写 3 行，每行一条后续修改建议。\n" +
	"修改建议是用户可能想接着提的要求，比如「改成更简短的版本」「换成更正式的语气」「改成要点列表」。每条不超过 15 个字，不要编号，和正文用同一种语言。\n" +
	"除了正文、@@@ 和这 3 行建议，不要写别的内容。";

/**
 * 创作请求用的系统提示词：提示词 + 输出格式的要求。
 * @param {string} persona 提示词（内置的或自己写的）
 * @returns {string} 交给模型的系统提示词
 */
export const composeSystem = persona => `${persona}\n\n${FORMAT}`;

/** 模型没给出建议（或给得不够三条）时补上的建议 */
export const DEFAULT_REFINEMENTS = ["改成更简短的版本", "换成更正式的语气", "换成更口语化的语气"];
/** 出错、没有真正的内容时用的建议：和 Siri 回答里的 suggestions 一样，三个空字符串 */
export const BLANK_REFINEMENTS = ["", "", ""];

/** 单独写着 @@@ 的一行；模型有时会给它加上 Markdown 的加粗、引用符号，一并认 */
const DIVIDER = /^[\s*_`>-]*@{3,}[\s*_`-]*$/;
/** 建议前面可能带的列表符号、引号；后面可能带的引号。中文放在数组里：打包时字符串里的中文会被转义成纯 ASCII，写在正则字面量里则不会 */
const LEADING = /* @__PURE__ */ new Set(["-", "*", ">", "•", "·", "–", "—", "「", "“", '"', "'", " ", "\t"]);
const TRAILING = /* @__PURE__ */ new Set(["」", "”", '"', "'", " "]);
/** 编号：1.  1)  1、  1）  1． */
const NUMBERING = /* @__PURE__ */ new RegExp("^\\d{1,2}\\s*[.)、）．]\\s*");
/** 一条建议最多多少个字 */
const MAX_REFINEMENT = 30;

/**
 * 整理一行建议：去掉列表符号、编号、引号，过长的截断。
 * @param {string} line 模型写的一行
 * @returns {string} 整理后的建议；整理完是空的返回空字符串
 */
function cleanRefinement(line) {
	const chars = Array.from(line.trim());
	while (chars.length > 0 && LEADING.has(chars[0])) chars.shift();
	while (chars.length > 0 && TRAILING.has(chars.at(-1))) chars.pop();
	return Array.from(chars.join("").replace(NUMBERING, "").trim()).slice(0, MAX_REFINEMENT).join("");
}

/**
 * 把模型的回答拆成「正文」和「三条修改建议」。
 * 约定的格式是：正文，单独一行 @@@，再是 3 行建议。没有 @@@ 时整段都是正文；建议不够三条时用 DEFAULT_REFINEMENTS 补齐。
 * 以最后一个单独成行的 @@@ 为界，所以正文里即使写了一行 @@@ 也不会被误拆。
 * @param {string} raw 模型的回答
 * @returns {{body:string,refinements:string[]}} 正文（可能为空，调用方要判断）和恰好三条建议
 */
export function splitCompose(raw) {
	const lines = raw.trim().split(/\r?\n/);
	const at = lines.findLastIndex(line => DIVIDER.test(line));
	if (at < 0) return { body: lines.join("\n").trim(), refinements: [...DEFAULT_REFINEMENTS] };
	const refinements = [...new Set(lines.slice(at + 1).map(cleanRefinement).filter(Boolean))].slice(0, 3);
	for (const fallback of DEFAULT_REFINEMENTS) if (refinements.length < 3 && !refinements.includes(fallback)) refinements.push(fallback);
	return { body: lines.slice(0, at).join("\n").trim(), refinements };
}

/** 写作工具子任务（校对、改写、总结）的内置系统提示词，按 group id 精准适配 */
const SUBTASK_PROMPTS = {
	proofread: "你是写作校对助手。修正用户文本中的错别字、语法、标点与语病，尽量保留原意、语气和结构。直接输出校对后的完整文本，不要寒暄或解释改动，不要使用 emoji。",
	rewrite: "你是写作改写助手。在保留核心意思的前提下按要求重写用户文本。直接输出改写后的完整文本，不要寒暄或解释，不要使用 emoji。",
	summarize: "你是内容总结助手。提炼用户文本的核心信息，忠实于原文、不编造。直接输出总结内容，不要寒暄，不要使用 emoji。",
};

/** 改写与总结子任务的语气 / 输出形式细化表（匹配 response_configuration_group_id） */
const GROUP_HINTS = [
	[/friendly/i, "语气要求：友好、亲切、自然。"],
	[/professional/i, "语气要求：专业、正式、得体。"],
	[/concise/i, "语气要求：精简、凝练、直奔主题。"],
	[/key.?point/i, "输出格式：提炼关键要点，每条简洁明了，用短横线开头。"],
	[/list/i, "输出格式：整理成清晰的条目列表，用短横线或数字开头。"],
	[/table/i, "输出格式：整理成清晰的表格，列出关键维度与对应内容。"],
];

/**
 * 构造写作工具各子任务的系统提示词。
 * - compose（撰写）：沿用用户自定义或内置 ComposePrompt，按需补充配图、联网路由、RequestUserInfoTool 说明与 @@@ 建议格式；
 * - proofread / rewrite / summarize：使用对应编辑指令，避免把待编辑原文误当作新文章提示词；仅当响应格式需要 refinements 时附加 @@@ 要求。
 * @param {string} persona 撰写提示词（内置或自定义）
 * @param {{task?:string,groupId?:string,hasRefinements?:boolean,canDraw?:boolean,canSearch?:boolean,hasAskUser?:boolean}} [options] 子任务与能力选项
 * @returns {string} 交给模型的系统提示词
 */
export function writingSystem(persona, { task = "compose", groupId = "", hasRefinements = true, canSearch = false, hasAskUser = false } = {}) {
	const parts = [task === "compose" ? persona : (SUBTASK_PROMPTS[task] ?? persona)];
	if (task !== "compose" && groupId) {
		for (const [pattern, hint] of GROUP_HINTS) if (pattern.test(groupId)) parts.push(hint);
	}
	const base = hasRefinements ? composeSystem(parts.join("\n")) : parts.join("\n");
	if (task !== "compose") return base;
	const extras = [];
	if (canSearch) extras.push("撰写内容需要查询最新新闻、实时数据或阅读网页链接时，调用 search_web 工具。");
	if (hasAskUser && persona === DEFAULT_COMPOSE_PROMPT) extras.push("仅当缺少关键必填信息且确实无法合理补全时，可调用 RequestUserInfoTool 向用户补充提问并给最多 3 个快捷选项。");
	return extras.length ? `${base}\n${extras.join("\n")}` : base;
}

/**
 * 把模型调用 RequestUserInfoTool 的参数整理为写作工具可直接展示的正文与三条可点选建议。
 * 兼容不同模型/客户端 schema 中的常见字段名（question / prompt / message / missing_fields / options / choices / suggestions）。
 * @param {Record<string, unknown>} args 工具调用参数
 * @param {string} [fallbackText] 模型同时返回的文字
 * @returns {{body:string,refinements:string[]}} 正文与三条建议
 */
export function formatUserInfoCall(args, fallbackText = "") {
	const obj = args && typeof args === "object" ? args : {};
	const question = [obj.question, obj.prompt, obj.prompt_question, obj.message, obj.title, obj.query, obj.clarification].find(v => typeof v === "string" && v.trim())?.trim() ?? "";
	const rawFields = Array.isArray(obj.missing_fields) ? obj.missing_fields : Array.isArray(obj.fields) ? obj.fields : [];
	const fields = rawFields
		.map(item => (typeof item === "string" ? item : (item?.label ?? item?.name ?? item?.question ?? "")))
		.map(text => String(text).trim())
		.filter(Boolean);
	const rawOptions = Array.isArray(obj.options) ? obj.options : Array.isArray(obj.choices) ? obj.choices : Array.isArray(obj.suggestions) ? obj.suggestions : [];
	const refinements = [...new Set(rawOptions.map(item => cleanRefinement(typeof item === "string" ? item : String(item?.label ?? item?.title ?? item?.value ?? ""))).filter(Boolean))].slice(0, 3);
	while (refinements.length < 3) refinements.push("");
	const lines = [];
	if (question) lines.push(question);
	else if (fallbackText.trim()) lines.push(fallbackText.trim());
	if (fields.length) {
		if (!lines.length) lines.push("为了帮你写得更准确，请补充以下信息：");
		for (const field of fields) lines.push(`- ${field}`);
	}
	return { body: lines.join("\n") || "请补充更多具体信息，以便为你生成内容。", refinements };
}
