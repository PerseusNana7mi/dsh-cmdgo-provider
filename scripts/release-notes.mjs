/** 从已发布标签和主线提交生成 GitHub Release 正文，包含直接推送的改动。 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import semver from 'semver'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd()
const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'))
const tag = 'v' + version
const site = process.env.GITHUB_SERVER_URL ?? 'https://github.com'
const repo = `${site}/${process.env.GITHUB_REPOSITORY ?? 'PerseusNana7mi/dsh-cmdgo-provider'}`
// 社区维护开始前的最后一个上游提交。首版只列接手之后的变更。
const forkBase = '9cc55bf2a672cb08ed234ed1090aee925e841d76'
const published = new Set(readFileSync(process.argv[2], 'utf8').split(/\r?\n/))
const previous = git('tag', '--merged', 'HEAD', '--list', 'v*').split('\n')
  .filter(t => published.has(t) && semver.valid(t) && semver.lt(t, version))
  .filter(t => semver.prerelease(version) || !semver.prerelease(t))
  .sort(semver.rcompare)[0]
const base = previous ?? forkBase

const groups = {
  feat: '新增功能',
  fix: '问题修复',
  perf: '性能改进',
  docs: '文档',
  other: '其他变更',
}
const items = new Map(Object.keys(groups).map(key => [key, []]))
// --first-parent 让每个合并的 PR 只出现一次。用 NUL 分隔，避免标题或正文换行打断记录。
const fields = git('log', '--first-parent', '-z', '--format=%H%x00%s%x00%b', `${base}..HEAD`).split('\0')
for (let i = 0; i + 2 < fields.length; i += 3) {
  const [sha, subject, body] = fields.slice(i, i + 3)
  let title = subject
  let link = `[${sha.slice(0, 7)}](${repo}/commit/${sha})`
  const pr = subject.match(/^Merge pull request #(\d+) from /)
  const external = subject.match(/^Merge ([\w.-]+\/[\w.-]+)#(\d+) by ([\w-]+): (.+)$/)
  if (pr) {
    title = body.trim().split('\n')[0] || subject
    link = `[#${pr[1]}](${repo}/pull/${pr[1]})`
  } else if (external) {
    const [, source, number, author, summary] = external
    title = summary
    link = `[${source}#${number}](${site}/${source}/pull/${number}) · ${author}`
  }
  const conventional = title.match(/^([a-z]+)(?:\([^)]+\))?!?:\s*(.+)$/)
  const kind = conventional?.[1]
  const text = (conventional?.[2] ?? title).replace(/[<>]/g, c => c === '<' ? '&lt;' : '&gt;')
  const group = items.has(kind) ? kind : 'other'
  items.get(group).push(`- ${text}（${link}）`)
}

console.log(`## ${tag} 更新日志\n`)
for (const [key, rows] of items) {
  if (rows.length) console.log(`### ${groups[key]}\n\n${rows.join('\n')}\n`)
}
console.log(`安装包为 \`${name}-${version}.tgz\`，可使用随附的 \`SHA256SUMS\` 校验。\n`)
const label = previous ? `${previous} → ${tag}` : '社区维护以来的全部变更'
console.log(`[查看${label}](${repo}/compare/${base}...${tag})`)
