# dsh-gated-pwsh · 带闸的 shell

本体那个 `pwsh` 工具走的是 DSH 内部另一条执行路，`tools/pre-execute` 钩子收不到它的调用，所以写入闸拦不住 shell。
这个插件自己注册一个 shell 工具 `sh`，把闸做在工具内部——跑命令之前先看码。

## 用法

```
sh   command: "Get-Content .\\README.md"          # 读：免码
sh   command: "Set-Content -Path a.txt -Value 1"  # 写：要码
     purpose: "把 a.txt 写成 1"
```

- **读类免码**：`Get-Content`、`Select-String`、`Get-ChildItem`、`Test-Path`、`git status/log/diff` 等。
- **写类要码**：`>` / `>>` 重定向、`Set-Content`、`Add-Content`、`Remove-Item`、`Move-Item`、`Copy-Item`、`[IO.File]::WriteAll*`、`git commit/push/rm`、`pnpm install`、`iex`、`Start-Process` 等。
- **一次一码**：码用掉就删 `open.json`，下一条写命令要重新读守则、重新拿码。
- 判不准时按「写」处理（fail-closed）。

## 开码

```
python state/agents/write-gate/open_write.py          # 打印守则 + 这一轮的码（sha256 前 8 位）
python state/agents/write-gate/open_write.py <码>      # 开一枚码
```

守则改一次，码就变，旧码作废。

## 边界（说实话）

- 这是「工具内」的闸：只要还留着本体 `pwsh`，就有绕过路。要真管住，得把本体的 `tool-pwsh` 关掉（profile 里 `- id: tool-pwsh` + `disabled: true`），只留这个。
- 命令判定靠正则，写得刁钻的命令能绕；它是让手慢一点的闸，不是沙箱。

## 日志

`state/agents/write-gate/.gated-pwsh.log`：每条被拒/放行的写命令都留痕（时间、命令前 160 字、purpose）。
