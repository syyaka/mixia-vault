import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const SyncCore = require("../sync-core.js");
const {
  normalizeSafeUrl,
  tokenizeLineWithUrls,
  extractSmartSnippets,
  itemHasLinks,
  itemHasSecrets,
  maskSecretPreview
} = require("../smart-content.js");

test("浏览器无模块加载器时可以通过全局对象调用纯函数", () => {
  const context = { URL };
  const source = readFileSync(new URL("../smart-content.js", import.meta.url), "utf8");
  runInNewContext(source, context);
  assert.equal(context.MixiaSmartContent.normalizeSafeUrl("example.com"), "https://example.com/");
  assert.deepEqual(Object.keys(context.MixiaSmartContent), Object.keys(require("../smart-content.js")));
});

test("网址归一化支持 HTTP、HTTPS、无协议的域名、端口、IPv4、IPv6 和中文域名", () => {
  const cases = [
    ["  HTTP://Example.COM:80/index?q=2#section  ", "http://example.com/index?q=2#section"],
    ["https://example.com", "https://example.com/"],
    ["example.com/path?one=1&two=2", "https://example.com/path?one=1&two=2"],
    ["sub.example.com:8443#section", "https://sub.example.com:8443/#section"],
    ["192.168.0.1:8080/router", "https://192.168.0.1:8080/router"],
    ["[2001:db8::1]:8443/path", "https://[2001:db8::1]:8443/path"],
    ["例子.测试/页面", "https://xn--fsqu00a.xn--0zwm56d/%E9%A1%B5%E9%9D%A2"],
    ["http://localhost:8080", "http://localhost:8080/"]
  ];
  for (const [input, expected] of cases) assert.equal(normalizeSafeUrl(input), expected, input);
});

test("网址归一化拦截非白名单协议、相对路径、非法主机及混淆输入", () => {
  const invalid = [
    "", "   ", null, 123, "文档", "relative/path", "//example.com", "example.com:65536",
    "127.0.0.999", "https://", "https:///example.com", "https://example.com/a b", "https://\\example.com",
    "javascript:alert(1)", "java\tscript:alert(1)", "DATA:text/html,hello", "vbscript:msgbox(1)",
    "file:///C:/temp/test.txt", "ftp://example.com", "mailto:user@example.com", "blob:https://example.com/unique",
    "https:example.com", "javascript:443/example.com", "<https://example.com>"
  ];
  for (const value of invalid) assert.equal(normalizeSafeUrl(value), null, String(value));
});

test("正文逐行分词保留原文，剥离中英文标点并识别同一行的多个链接", () => {
  const line = '去看（https://example.com:8443/a?q=1&x=2）。再看“http://docs.example.org#部分”，最后是 "https://last.test/end"。';
  const tokens = tokenizeLineWithUrls(line);
  assert.deepEqual(tokens, [
    { type: "text", text: "去看（" },
    { type: "url", text: "https://example.com:8443/a?q=1&x=2", href: "https://example.com:8443/a?q=1&x=2" },
    { type: "text", text: "）。再看“" },
    { type: "url", text: "http://docs.example.org#部分", href: "http://docs.example.org/#%E9%83%A8%E5%88%86" },
    { type: "text", text: '”，最后是 "' },
    { type: "url", text: "https://last.test/end", href: "https://last.test/end" },
    { type: "text", text: '"。' }
  ]);
  assert.equal(tokens.map(({ text }) => text).join(""), line);
  const adjacent = "网址=https://one.test/a，https://two.test/b;https://three.test/c";
  assert.equal(tokenizeLineWithUrls(adjacent).filter(({ type }) => type === "url").length, 3);
});

test("正文保留 URL 自身的成对括号和 IPv6 方括号，剥离外层括号与结尾符号", () => {
  const line = "[http://[::1]:8080/path], (https://wiki.example/Title_(part_(two)))。<https://other.test/list[a,b]>; https://last.test/ok.:";
  const tokens = tokenizeLineWithUrls(line);
  assert.deepEqual(tokens.filter(({ type }) => type === "url").map(({ text }) => text), [
    "http://[::1]:8080/path",
    "https://wiki.example/Title_(part_(two))",
    "https://other.test/list[a,b]",
    "https://last.test/ok"
  ]);
  assert.equal(tokens.map(({ text }) => text).join(""), line);
});

test("正文分词保留非白名单协议、无效网址和普通文本", () => {
  const line = '<img src=x onerror=alert(1)> javascript:alert(1) data:text/plain,https://example.com/ file:///tmp/readme ftp://example.com blob:https://example.com/id http://localhost 无协议域名 example.com';
  const tokens = tokenizeLineWithUrls(line);
  assert.deepEqual(tokens.filter(({ type }) => type === "url").map(({ text }) => text), ["http://localhost"]);
  assert.deepEqual(tokenizeLineWithUrls("https://:456 javascript:alert(1)"), [{ type: "text", text: "https://:456 javascript:alert(1)" }]);
  assert.deepEqual(tokenizeLineWithUrls(""), []);
  assert.equal(tokens.map(({ text }) => text).join(""), line);
});

test("多行正文提取 URL、标准邮箱、常见密钥和中英文键值对，并去重脱敏", () => {
  const bearer = "Bearer demo.0123456789_xyz==";
  const content = [
    "网址 https://example.com/docs?q=1，https://EXAMPLE.COM:443/docs?q=1",
    "支持邮箱 alice+team@example.com 和 alice+team@example.com",
    "sk-demo0123456789 ghp_sample012345 ghO_sample543210 AKIA0123456789ABCDEF",
    bearer,
    "随机串 a8bdPQx_67wurPL-2mCEq",
    "密码：短口令；账号: 管理员",
    "口令: long-password-1234",
    "API_Key = demo-secret-01234567",
    "Username：tester",
    "token: sk-demo0123456789",
    "key: https://example.com/docs?q=1",
    "  - 用户名：另一位用户"
  ].join("\r\n");
  const snippets = extractSmartSnippets(content);
  const byValue = new Map(snippets.map((snippet) => [snippet.value, snippet]));
  assert.equal(snippets.length, 14);
  assert.deepEqual(byValue.get("https://example.com/docs?q=1"), {
    kind: "url", label: "网址", display: "example.com/docs", value: "https://example.com/docs?q=1"
  });
  assert.deepEqual(byValue.get("alice+team@example.com"), {
    kind: "email", label: "邮箱", display: "alice+team@example.com", value: "alice+team@example.com"
  });
  for (const value of ["sk-demo0123456789", "ghp_sample012345", "ghO_sample543210", "AKIA0123456789ABCDEF", bearer, "a8bdPQx_67wurPL-2mCEq"]) {
    assert.equal(byValue.get(value).kind, "token", value);
    assert.equal(byValue.get(value).masked, true);
    assert.equal(byValue.get(value).display, maskSecretPreview(value));
  }
  assert.deepEqual(byValue.get("短口令"), { kind: "kv", label: "密码", display: "••••••", value: "短口令", masked: true });
  assert.deepEqual(byValue.get("管理员"), { kind: "kv", label: "账号", display: "管理员", value: "管理员" });
  assert.equal(byValue.get("long-password-1234").display, "long…1234");
  assert.equal(byValue.get("demo-secret-01234567").label, "API_Key");
  assert.equal(byValue.get("tester").label, "Username");
  assert.equal(byValue.get("另一位用户").label, "用户名");
});

test("提取过滤 URL 内的邮箱和令牌、明显非密钥的长串和无效邮箱", () => {
  const lines = [
    "https://example.com/ghp_sample1234?user=alice@example.org&key=sk-sample1234",
    "用户补充说明用户补充说明用户补充说明用户补充说明",
    "123456789012345678901234 abcdefghijklmnopqrstuvwxyz abcdefghij1234567890",
    "无效邮箱 .name@example.org name..part@example.org bad@-host.example"
  ];
  assert.deepEqual(extractSmartSnippets(lines.join("\n")).map(({ kind }) => kind), ["url"]);
  const url = `https://example.com/${"a".repeat(60)}?query=xyz`;
  const [snippet] = extractSmartSnippets(url);
  assert.equal(snippet.value, url);
  assert.ok(snippet.display.endsWith("…"));
  assert.ok(!snippet.display.includes("query"));
});

test("胶囊最多保留 24 个，重复值后来被标为密码时以脱敏显示", () => {
  const content = [
    "账号: 示例账户",
    ...Array.from({ length: 30 }, (_, i) => `用户${i}@example.com user${i}@example.com`),
    "密码: 示例账户"
  ].join("\n");
  const snippets = extractSmartSnippets(content);
  assert.equal(snippets.length, 24);
  assert.deepEqual(snippets[0], { kind: "kv", label: "密码", display: "••••••", value: "示例账户", masked: true });
  assert.equal(new Set(snippets.map(({ value }) => value)).size, 24);
});

test("掩码保留长值首尾各四个字符，短值统一显示六个圆点", () => {
  for (const value of ["", "123456789", "短密钥", undefined]) assert.equal(maskSecretPreview(value), "••••••");
  assert.equal(maskSecretPreview("1234567890"), "1234…7890");
  assert.equal(maskSecretPreview("甲乙丙丁戊己庚辛壬癸"), "甲乙丙丁…庚辛壬癸");
  assert.equal(maskSecretPreview("🙂甲乙丙丁戊己庚辛壬癸"), "🙂甲乙丙…庚辛壬癸");
});

test("视图判断兼容无结构字段的历史条目、空数组及只含快捷字段的新条目", () => {
  const cases = [
    [undefined, false, false],
    [{ title: "旧便签", content: "旧正文" }, false, false],
    [{ content: "https://example.com/" }, true, false],
    [{ content: "密码：示例" }, false, true],
    [{ content: "邮件 user@example.com，网址 https://example.com" }, true, true],
    [{ links: [], secrets: [], content: "" }, false, false],
    [{ links: [{ id: "l", url: "https://example.com/" }] }, true, false],
    [{ secrets: [{ id: "s", username: "用户", value: "" }] }, false, true],
    [{ links: [{ url: "http://example.com/" }], secrets: [{ value: "示例" }] }, true, true]
  ];
  for (const [item, links, secrets] of cases) {
    assert.equal(itemHasLinks(item), links);
    assert.equal(itemHasSecrets(item), secrets);
  }
});

test("旧记录与 v1.3 记录沿用 v2 云同步密文格式，两端解密后字段完全一致", async () => {
  const password = "测试主密码#2026";
  const { key, meta } = await SyncCore.createVaultV2(password, "smart-content-vault", 100000);
  const { key: remoteKey } = await SyncCore.unlockVaultAny(
    password,
    SyncCore.deserializeMetaFromCloud(SyncCore.serializeMetaForCloud(meta))
  );
  const oldItem = {
    id: "legacy-note", title: "旧记录", content: "https://example.com\n邮箱 user@example.com", tags: ["历史"],
    pinned: true, createdAt: 1700000000000, updatedAt: 1700000000500, deletedAt: null, files: []
  };
  const currentItem = {
    ...oldItem, id: "structured-note", title: "", content: "",
    links: [{ id: "link-1", title: "路由器", url: "http://[::1]:8080/admin?x=1&y=2" }],
    secrets: [
      { id: "secret-1", label: "测试服务", username: "user@example.com", value: "  模拟密码#2026🙂  " },
      { id: "secret-2", label: "仅密钥", username: "", value: "mock-demo-0123456789" },
      { id: "secret-3", label: "仅账号", username: "管理账号", value: "" }
    ]
  };
  for (const item of [oldItem, currentItem]) {
    const aad = `item:${item.id}`;
    const { iv, ciphertext } = await SyncCore.encryptText(JSON.stringify(item), key, aad);
    const wire = JSON.parse(JSON.stringify({
      id: item.id, iv: SyncCore.bytesToBase64(iv), ciphertext: SyncCore.bytesToBase64(ciphertext)
    }));
    assert.ok(!Object.hasOwn(wire, "links"));
    assert.ok(!Object.hasOwn(wire, "secrets"));
    const fetchedBytes = SyncCore.base64ToBytes(wire.ciphertext);
    const fetchedIv = SyncCore.base64ToBytes(wire.iv);
    const restored = JSON.parse(await SyncCore.decryptText(fetchedBytes, fetchedIv, remoteKey, `item:${wire.id}`));
    assert.deepEqual(restored, item);
    assert.equal(itemHasLinks(restored), true);
    assert.equal(itemHasSecrets(restored), true);
    await assert.rejects(() => SyncCore.decryptText(fetchedBytes, fetchedIv, remoteKey, "item:wrong-id"));
  }
  const conflict = SyncCore.buildConflictCopyItem(currentItem);
  assert.notEqual(conflict.id, currentItem.id);
  assert.deepEqual(conflict.links, currentItem.links);
  assert.deepEqual(conflict.secrets, currentItem.secrets);
});
