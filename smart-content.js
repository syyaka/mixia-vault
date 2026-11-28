"use strict";

(function (globalScope) {
  const WEB_PREFIX = /^https?:\/\//i;
  const BARE_HOST = /^(?:(?:[\p{L}\p{N}\p{M}-]+\.)+[\p{L}\p{N}\p{M}-]+\.?|\[[\da-f:.]+\])(?::\d+)?(?=[/?#]|$)/iu;
  const URL_CANDIDATE = /(^|[^a-z0-9_+./@%&?#\\-])((?:javascript|vbscript|data|file|blob|mailto):[^\s<>"'`，。；！？、：（）【】《》“”‘’「」『』…]*|[a-z][a-z\d+.-]*:\/\/(?:[^\s<>"'`，。；！？、：（）【】《》“”‘’「」『』…,;]|[,;](?!https?:\/\/))+)/gi;
  const EMAIL_PATTERN = /(^|[^\w.!#$%&'*+/=?^_`{|}~@-])([a-z\d!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z\d!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,})(?![\w@/-]|\.[a-z\d-])/gi;
  const TOKEN_PATTERN = /(^|[^\w./@%?=#-])(Bearer[ \t]+[a-z\d._~+/-]{6,}={0,2}|(?:sk-|gh[posur]_)[a-z\d_-]{6,}|AKIA[a-z\d]{16}|[a-z\d_-]{20,})(?![\w/@%-]|\.[a-z\d])/gi;
  const KEY_PATTERN = /(?:^|[;；,，])[^\S\r\n]*(?:[-*][ \t]+)?(密码|口令|密钥|令牌|账号|帐号|用户名|账户|邮箱|电子邮箱|(?:api|access|refresh|secret|private)[ _-]+(?:key|token)|password|pass|pwd|token|key|secret|username|user[ _-]+name|user|account|e-?mail)[^\S\r\n]*[:：=＝]/gi;
  const SENSITIVE_KEY = /密|口令|令牌|pass|pwd|token|key|secret/i;
  const MAX_SNIPPETS = 24;

  function normalizeSafeUrl(raw) {
    if (typeof raw !== "string") return null;
    let text = raw.trim();
    if (!text || /[\s\u0000-\u001f\u007f\\<>]/.test(text)) return null;
    if (!WEB_PREFIX.test(text)) {
      if (!BARE_HOST.test(text)) return null;
      text = `https://${text}`;
    }
    if (!/^https?:\/\/[^/?#]/i.test(text)) return null;
    try {
      const url = new URL(text);
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  }

  function trimUrlEnding(candidate) {
    const balances = { "(": 0, "[": 0, "{": 0 };
    const openingFor = { ")": "(", "]": "[", "}": "{" };
    const unmatchedClosings = new Set();
    for (let index = 0; index < candidate.length; index += 1) {
      const character = candidate[index];
      if (Object.hasOwn(balances, character)) balances[character] += 1;
      const opening = openingFor[character];
      if (!opening) continue;
      if (balances[opening]) balances[opening] -= 1;
      else unmatchedClosings.add(index);
    }

    let end = candidate.length;
    while (end > 0 && (/[.,;:!?]/.test(candidate[end - 1]) || unmatchedClosings.has(end - 1))) end -= 1;
    return candidate.slice(0, end);
  }

  function tokenizeLineWithUrls(line) {
    const source = String(line ?? "");
    const tokens = [];
    let start = 0;
    for (const match of source.matchAll(URL_CANDIDATE)) {
      const [, prefix, candidate] = match;
      // 跳过其他协议的整个匹配，避免把其中嵌套的 HTTP 地址变成链接。
      if (!WEB_PREFIX.test(candidate)) continue;
      const text = trimUrlEnding(candidate);
      const href = normalizeSafeUrl(text);
      if (!href) continue;
      const index = match.index + prefix.length;
      if (index > start) tokens.push({ type: "text", text: source.slice(start, index) });
      tokens.push({ type: "url", text, href });
      start = index + text.length;
    }
    if (start < source.length) tokens.push({ type: "text", text: source.slice(start) });
    return tokens;
  }

  function maskSecretPreview(value) {
    const characters = Array.from(String(value ?? ""));
    if (characters.length < 10) return "••••••";
    return `${characters.slice(0, 4).join("")}…${characters.slice(-4).join("")}`;
  }

  function urlPreview(href) {
    const url = new URL(href);
    const path = url.pathname === "/" ? "" : url.pathname;
    return `${url.host}${path.length > 34 ? `${path.slice(0, 33)}…` : path}`;
  }

  function extractSmartSnippets(content) {
    const snippets = new Map();

    function add(kind, label, value, masked = false) {
      const previous = snippets.get(value);
      // 同一值也被标为凭据时，优先保留脱敏预览。
      if (previous && (previous.masked || !masked)) return;
      if (!previous && snippets.size >= MAX_SNIPPETS) return;
      const display = masked ? maskSecretPreview(value) : kind === "url" ? urlPreview(value) : value;
      const snippet = { kind, label, display, value };
      if (masked) snippet.masked = true;
      snippets.set(value, snippet);
    }

    function scanPlainText(text) {
      const withoutEmails = text.replace(EMAIL_PATTERN, (_match, prefix, value) => {
        add("email", "邮箱", value);
        return `${prefix} `;
      });
      for (const [, , value] of withoutEmails.matchAll(TOKEN_PATTERN)) {
        const typical = /^(?:Bearer[ \t]|sk-|gh[posur]_|AKIA)/i.test(value);
        if (typical || (/[a-z]/i.test(value) && /\d/.test(value) && /[-_]/.test(value))) {
          add("token", "密钥", value, true);
        }
      }
    }

    for (const line of String(content ?? "").split(/\r\n?|\n/)) {
      const tokens = tokenizeLineWithUrls(line);
      for (const token of tokens) {
        if (token.type === "url") add("url", "网址", token.href);
      }

      // 保留原下标，避免把 URL 内的文本识别为键名、邮箱或密钥。
      const plain = tokens.map((token) => token.type === "url" ? " ".repeat(token.text.length) : token.text).join("");
      const keys = [...plain.matchAll(KEY_PATTERN)];
      scanPlainText(keys.length ? plain.slice(0, keys[0].index) : plain);
      for (const [index, match] of keys.entries()) {
        const label = match[1];
        const end = keys[index + 1]?.index ?? line.length;
        // 键名在去除 URL 的行中识别，键值从原文取出。
        const start = match.index + match[0].length;
        const value = line.slice(start, end).trim();
        if (!value || (WEB_PREFIX.test(value) && normalizeSafeUrl(value))) continue;
        add("kv", label, value, SENSITIVE_KEY.test(label));
      }
    }
    return [...snippets.values()];
  }

  function itemHasLinks(item) {
    return Boolean(item?.links?.length) || extractSmartSnippets(item?.content).some(({ kind }) => kind === "url");
  }

  function itemHasSecrets(item) {
    return Boolean(item?.secrets?.length) || extractSmartSnippets(item?.content).some(({ kind }) => kind !== "url");
  }

  const api = Object.freeze({
    normalizeSafeUrl,
    tokenizeLineWithUrls,
    extractSmartSnippets,
    itemHasLinks,
    itemHasSecrets,
    maskSecretPreview
  });

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  globalScope.MixiaSmartContent = api;
})(globalThis);
