// @ts-check
"use strict";

const fs = require("fs");
const path = require("path");
const packed = path.join(__dirname, "shared", "session-activity.js");
const activity = require(fs.existsSync(packed) ? packed : "../shared/session-activity");

/** 观测失败不影响工具执行；超大输入直接丢弃，不打印、不重试、不接触会话正文文件。 */
async function main() {
  let size = 0;
  const chunks = [];
  for await (const part of process.stdin) {
    size += part.length;
    if (size <= 1024 * 1024) chunks.push(part);
    else chunks.length = 0;
  }
  if (!chunks.length) return;
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  activity.recordPostToolUse(process.argv[2] === "--ide" ? "ide" : "desktop", event);
}

if (require.main === module) main().catch(() => {}).finally(() => process.stdout.write("{}\n"));
