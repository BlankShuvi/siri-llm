import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { bytesToBase64 } from "../src/bytes.mjs";
import { extractMessageUrls, extractWebContent, fetchWebPages, isTextMime, resolveAttachments } from "../src/media.mjs";
import { fakePng } from "./helpers.mjs";

async function startFileServer(handler) {
	const server = createServer(handler);
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		close: () => {
			server.closeAllConnections();
			return new Promise(resolve => server.close(resolve));
		},
	};
}

test("isTextMime：识别纯文本与代码类 MIME，不把 PDF 和图片当纯文本", () => {
	for (const [mime, name, expected] of [
		["text/plain; charset=utf-8", "", true],
		["text/markdown", "", true],
		["application/json", "", true],
		["application/octet-stream", "notes.md", true],
		["application/pdf", "doc.pdf", false],
		["image/png", "a.png", false],
	]) {
		assert.equal(isTextMime(mime, name), expected, `${mime} ${name}`);
	}
});

test("extractMessageUrls：只从最后一条用户消息提去重链接，剥离中英文标点、跳媒体后缀与元数据地址、最多 2 条", () => {
	const msgs = [
		{ role: "user", parts: [{ type: "text", text: "旧链接 https://old.example/1" }] },
		{ role: "assistant", parts: [{ type: "text", text: "好的" }] },
		{
			role: "user",
			parts: [
				{ type: "text", text: "[文件：a.txt]\nhttps://inside-file.example/skip" },
				{
					type: "text",
					text: "对比 https://a.example/post?id=1，和 https://b.example/doc）。还有 https://a.example/post?id=1、图片 https://img.example/x.png、元数据 http://169.254.169.254/latest 以及第三条 https://c.example/3",
				},
			],
		},
	];
	assert.deepEqual(extractMessageUrls(msgs), ["https://a.example/post?id=1", "https://b.example/doc"]);
});

test("extractWebContent：清理 script/style/注释、提取标题、解码实体并截断超长文本", () => {
	const html = "<!doctype html><html><head><title>测试 &amp; 标题</title><style>body{color:red}</style></head><body><!-- 注释 --><script>alert(1)</script><h1>第一章</h1><p>正文 &lt;100&gt; &#65;&#x42;</p></body></html>";
	assert.deepEqual(extractWebContent(html, "text/html; charset=utf-8"), { title: "测试 & 标题", text: "第一章\n\n正文 <100> AB", truncated: false });
	assert.equal(extractWebContent("纯文本内容", "text/plain").text, "纯文本内容");
});

test("resolveAttachments：解码内联纯文本文件，并真实下载远程 PNG、远程 PDF、远程文本及降级处理错误", async t => {
	const png = fakePng(120, 80, 32);
	const pdf = Buffer.from("%PDF-1.7\nhello pdf");
	const srv = await startFileServer((req, res) => {
		if (req.url === "/photo.png") {
			res.writeHead(200, { "content-type": "image/png" });
			return res.end(Buffer.from(png));
		}
		if (req.url === "/paper.pdf") {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			return res.end(pdf);
		}
		if (req.url === "/notes.md") {
			res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
			return res.end("# 待办\n- 买牛奶");
		}
		res.writeHead(404);
		res.end("not found");
	});
	t.after(() => srv.close());
	surge.reset();

	const input = [
		{
			role: "user",
			parts: [
				{ type: "file", mime: "text/plain", data: bytesToBase64(Buffer.from("内联内容", "utf8")), filename: "inline.txt" },
				{ type: "image_url", url: `${srv.url}/photo.png` },
				{ type: "file_url", url: `${srv.url}/paper.pdf`, filename: "paper.pdf" },
				{ type: "file_url", url: `${srv.url}/notes.md`, filename: "notes.md" },
				{ type: "image_url", url: `${srv.url}/missing.png` },
			],
		},
	];
	const [out] = await resolveAttachments(input, { left: () => 30 });
	assert.deepEqual(out.parts[0], { type: "text", text: "[文件：inline.txt]\n内联内容" });
	assert.deepEqual(out.parts[1], { type: "image", mime: "image/png", data: bytesToBase64(png) });
	assert.deepEqual(out.parts[2], { type: "file", mime: "application/pdf", data: bytesToBase64(pdf), filename: "paper.pdf" });
	assert.deepEqual(out.parts[3], { type: "text", text: "[文件：notes.md]\n# 待办\n- 买牛奶" });
	assert.match(out.parts[4].text, /无法读取远程附件.*HTTP 404/);
});

test("fetchWebPages：真实抓取本地 HTML 页面正文并生成来源卡片，忽略二进制响应和失败地址", async t => {
	const srv = await startFileServer((req, res) => {
		if (req.url === "/article") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end("<html><head><title>科技快讯</title></head><body><p>苹果智能迎来更新。</p></body></html>");
		}
		if (req.url === "/bin") {
			res.writeHead(200, { "content-type": "application/pdf" });
			return res.end("%PDF-1.7");
		}
		res.writeHead(500);
		res.end("err");
	});
	t.after(() => srv.close());
	surge.reset();

	const { contextText, annotations } = await fetchWebPages([`${srv.url}/article`, `${srv.url}/bin`], { left: () => 30 });
	assert.match(contextText, /\[网页内容：科技快讯/);
	assert.match(contextText, /苹果智能迎来更新。/);
	assert.deepEqual(annotations, [{ type: "url_citation", url_citation: { index: 0, title: "科技快讯", url: `${srv.url}/article` } }]);
});
