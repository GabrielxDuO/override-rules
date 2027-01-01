import { execFileSync, execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf-8"));
const tag = `src-v${version}`;

// Fork 不一定带有上游标签，保留历史日志，只生成上次更新以来的记录。
// 使用与 npm version 相同的本地 Git，参数固定且不经过 shell。
// eslint-disable-next-line sonarjs/no-os-command-from-path
const base = execFileSync("git", ["log", "-1", "--format=%H", "--", "CHANGELOG.md"], {
	encoding: "utf8",
}).trim();
execSync(`npx git-cliff --tag ${tag} --prepend CHANGELOG.md ${base}..HEAD`, { stdio: "inherit" });
