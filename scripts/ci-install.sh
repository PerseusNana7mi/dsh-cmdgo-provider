#!/usr/bin/env bash
# 在干净的 Actions 工作区组装单一版本的 peer，避免 npm 另选一套宿主。
set -euo pipefail

dsh="${1:?缺少 DSH 版本}"
case "$dsh" in
  0.2.0-rc.2) peers=(cordis@4.0.4 cosmokit@1.8.6 schemastery@3.18.4 cordis-plugin-loader@1.0.5) ;;
  0.3.0-rc.1) peers=(cordis@4.2.0 cosmokit@1.10.0 schemastery@3.20.0 cordis-plugin-loader@1.2.0 "dsh-error@$dsh") ;;
  *) echo "没有为 DSH $dsh 配置测试依赖" >&2; exit 1 ;;
esac
for name in llm credentials launch-environment settings timeout util-values attachment; do
  peers+=("dsh-$name@$dsh")
done

if [[ -e node_modules || -L node_modules ]]; then
  echo '请在没有 node_modules 的独立副本中运行' >&2
  exit 1
fi
host=$(mktemp -d)
node -p 'JSON.stringify({private: true, devDependencies: require("./package.json").devDependencies})' > "$host/package.json"
npm install --prefix "$host" --legacy-peer-deps --no-save --no-package-lock \
  --ignore-scripts --no-audit --no-fund "${peers[@]/#/@deepseek-ai/}"
ln -s "$host/node_modules" node_modules
