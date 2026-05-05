# Virtual Sell Bot

一个本地优先的回购触发卖出执行器。前端只负责任务配置和状态展示，OKX API key、RPC key、EVM 私钥都在后端环境变量里。

## 当前实现

- 多任务：每个 token CA 一个独立任务。
- 触发：监听 ERC-20 `Transfer(to = buybackAddress)`。
- 防噪音：默认要求同一笔 tx 的发起人是回购地址，并且有 `$VIRTUAL` 从回购地址流出。
- 执行：触发后读取卖出钱包 token 全余额，默认换成 Base 链 $VIRTUAL，通过 OKX DEX Swap API 生成交易并用后端私钥签名广播。
- 访问保护：配置 `ADMIN_TOKEN` 后，前端会显示登录页，后端任务 API 也会校验 Bearer token。
- 一次性：成功卖出后任务进入 `sold` 并自动禁用；dry-run 会进入 `dry_run_complete`。
- 延迟记录：记录检测时间、指令时间、OKX 返回时间、广播时间、链上成交区块时间。
- 安全默认值：`DRY_RUN=true`，不会广播交易。

Degen Claw 官方文档当前规则：AI Council 每周一选 top 10；Pot 从 Tuesday 08:00 SGT 开始运行 7 天；盈利的 50% 用于对应 agent token buyback & burn；burn 在 settlement 后 24h 内执行。

## 本地运行

```bash
npm install
copy .env.example .env
npm run dev
```

打开 `http://127.0.0.1:5173`。

## 实盘前配置

编辑 `.env`：

```bash
RPC_HTTP_URL=https://...
RPC_HTTP_URLS=https://primary-rpc,https://backup-rpc
RPC_WS_URL=wss://...
SELL_WALLET_ADDRESS=0x...
EVM_PRIVATE_KEY=0x...

OKX_API_KEY=...
OKX_SECRET_KEY=...
OKX_PASSPHRASE=...
OKX_PROJECT_ID=...

DEFAULT_TO_TOKEN_ADDRESS=0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b
BUYBACK_SPEND_TOKEN_ADDRESS=0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b
REQUIRE_BUYBACK_TX_VALIDATION=true
DRY_RUN=false
AUTO_APPROVE_ON_SELL=false
ADMIN_TOKEN=change-me
```

`ADMIN_TOKEN` 就是前端登录密码。云服务器部署时建议必须设置，并配合 HTTPS 或只允许自己的 IP 访问。

`RPC_HTTP_URL` 是主 HTTP RPC，用于读链、准备 nonce 和签名请求；`RPC_HTTP_URLS` 是并发广播列表。程序会对同一笔已签名 raw transaction 同时广播到列表里的所有 RPC，谁先接受就用谁返回的 tx hash。

建议先保持 `DRY_RUN=true` 创建任务并点“模拟”，确认状态机和延迟记录正常。实盘前对每个任务点“预授权”，避免触发时再发 approve 交易。

## 云服务器部署

```bash
docker build -t virtual-sell-bot .
docker run -d --name virtual-sell-bot --env-file .env -p 8787:8787 -v %cd%/data:/app/data virtual-sell-bot
```

Linux 服务器把最后的 volume 改成：

```bash
-v $(pwd)/data:/app/data
```

云端建议放在离 RPC 节点和 OKX API 网络质量更好的区域，并使用付费 WebSocket RPC。

## 重要限制

- 第一版需要手动填写回购钱包地址。自动发现回购地址需要继续从官方 burn tx、PotAgent 钱包或历史 buyback tx 归纳。
- 当前监听逻辑是 token 流入回购钱包。如果官方改成直接买入并 burn，或使用不同中转钱包，需要调整触发条件。
- `AUTO_APPROVE_ON_SELL=true` 会在触发时自动补授权，但会增加一次链上交易延迟；速度优先时应提前预授权。
