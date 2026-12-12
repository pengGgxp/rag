import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 目录改名必须提交真实的 tree_revision。
//
// `GET /resources/browse?view=oss` 的目录项来自对象存储直列，body 里不带 revision；
// 后端 `PUT /resources/directories` 期望的是台账算出的 tree_revision（通过
// `POST /resources/operations/delete-preview` 的 confirmation 返回）。如果把直列条目上
// 的对象修订当作目录树修订提交，目录改名会稳定 409。这条测试锁定两条改名路径都
// 走 `api.directoryRevision(...)`，并且不再优先取实体上的 `revision`。

const source = readFileSync(new URL("../features/resources/willow/willow-explorer.tsx", import.meta.url), "utf8");

/** 取出命名函数或 `const x = useCallback(` 的片段，避免跨函数匹配。 */
function bodyOf(name, nextName) {
  const hits = [`function ${name}`, `const ${name} = useCallback(`]
    .map((marker) => source.indexOf(marker))
    .filter((index) => index >= 0);
  assert.ok(hits.length, `找不到函数 ${name}`);
  const start = Math.min(...hits);
  const end = nextName
    ? Math.max(source.indexOf(`function ${nextName}`, start), source.indexOf(`const ${nextName} = useCallback(`, start))
    : -1;
  return source.slice(start, end === -1 ? source.length : end);
}

test("目录改名一律按需核对真实 tree_revision，不沿用实体的 revision", () => {
  const submit = bodyOf("submitCreate");
  // 改名分支在「新建」分支之后，取最后一处，避免误取新建目录的分支。
  const branchStart = submit.lastIndexOf('if (create.kind === "directory")');
  const directoryBranch = submit.slice(branchStart, submit.indexOf("} else {", branchStart));
  assert.match(directoryBranch, /api\.directoryRevision\(create\.path\)/,
    "目录改名必须用 api.directoryRevision(create.path) 取 tree_revision");
  assert.doesNotMatch(directoryBranch, /entity\.revision/,
    "目录改名不能把直列实体上的 revision 当 tree_revision");
  assert.doesNotMatch(directoryBranch, /typeof\s+\w+\.revision\s*===\s*"string"/,
    "目录改名不应再按「实体有 revision 就用实体」分支");
});

test("SVAR 重命名拦截同样按需核对目录 tree_revision", () => {
  const init = bodyOf("init", "");
  const renameBlock = init.slice(init.indexOf('intercept("rename-file"'), init.indexOf('intercept("create-file"'));
  assert.ok(renameBlock.length > 0, "找不到 rename-file 拦截");
  assert.match(renameBlock, /await api\.directoryRevision\(current\)/,
    "rename-file 拦截必须用 api.directoryRevision(current) 取 tree_revision");
  assert.doesNotMatch(renameBlock, /typeof item\.revision === "string" \? item\.revision/,
    "rename-file 拦截不能优先取实体 revision 当目录 tree_revision");
});

test("文件改名仍走「按路径登记后带 revision」的正式做法", () => {
  const submit = bodyOf("submitCreate");
  assert.match(submit, /api\.linkByPath\(create\.path\)/, "文件改名必须先按路径登记台账身份");
  assert.match(submit, /api\.renameFile\(linked\.id, next, linked\.revision/,
    "文件改名应携带登记返回的 revision");
});
