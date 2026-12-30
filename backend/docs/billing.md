# Table Folk 月付与积分

## 已确定的商品

以下金额均为美元。当前只展示月付和独立积分包，取消旧年价、$99 档、无限档和关联种子优惠的公开展示。

| 月付档位 | 每月价格 | 托管网站 | 每个服务月的 AI 积分 |
| --- | ---: | ---: | ---: |
| Maintain | $9.90 | 1 | 0 |
| Build | $29.00 | 1 | 2,000 |

两档均包含自定义域名接入、HTTPS、在线订位、访客统计和手动修改内容。两档都能加购 AI 积分。商家可以在建站阶段选择 Build，之后按需要转为 Maintain。

| 加购积分 | 一次性价格 |
| ---: | ---: |
| 500 | $7 |
| 1,000 | $14 |
| 2,000 | $28 |
| 5,000 | $70 |

- Build 的积分按订阅服务月刷新，不结转。先扣套餐积分，额外购买的积分长期有效。
- 当月使用 2,000 积分时，Maintain 加购共 $37.90，Build 省 $8.90。页面按目录中的整数美分计算，缺少可比报价时隐藏差额。
- AI 建站、对话修改、菜单识别和图片处理纳入积分预算。纯手工编辑、预览和发布不消耗 AI 积分。用完积分后，已托管网站、预约和访客统计继续运行。
- 现有测试用量按 100 Token 折算 1 积分。图片计价、失败返还、免费体验、换档生效日期、到期宽限和退款细则仍待确定。测试记录不会自动变成付费额度。

## PayPal Sandbox

公开定价和普通商家账单保持预览。已验证的平台管理员用商家会话登录工作区，在任一工作区页面右上角的积分余额旁选择 Plans & credits 进入付款页。管理台使用独立登录，在「用量与账单 → 沙箱交易」查看订单、实收、退款和订阅状态。模拟交易不会写入正式订阅、AI 额度或收入。管理台系统状态和健康检查只报告本机配置，不能证明 PayPal 凭证有效。

### Railway 和 PayPal 配置

1. 先保持 `PAYPAL_ENABLED=false`。核对目标库已包含 001–032，再通过项目迁移流程执行 `033_paypal_sandbox.sql`。四张新表均启用行级安全。同步发布 Frontend 和 Backend。旧前端不能识别新管理员概览。
2. 仅在 Railway Backend 设置下表变量。检查 `APP_ORIGIN` 与用于登录测试的 HTTPS 主站完全一致。回跳、Cookie 和 CSRF 校验依赖这个地址。无需创建产品或填写 Plan ID，首次订阅时由服务端创建并校验月付计划。
3. 在同一个 PayPal Sandbox App 内配置 HTTPS Webhook。当前 Railway 入口为 `https://frontend-production-bd43654b.up.railway.app/api/v1/billing/paypal/webhook`。前端将 `/api/*` 反向代理给 Backend。使用此条 Webhook 自己的 ID。未来更换主站时同步检查回调配置。
4. 检查事件选择，启用测试开关并重新部署 Backend。检查 `GET /api/v1/health/ready` 返回 `payment_status=sandbox` 和 `payment_enabled=false`。后者始终表示真实收款关闭。

| 变量 | 取值 |
| --- | --- |
| `PAYPAL_ENVIRONMENT` | `sandbox`。本版本不连接 Live，即使打开开关也无法真实收款 |
| `PAYPAL_CLIENT_ID`、`PAYPAL_CLIENT_SECRET` | 同一 Sandbox App 的完整凭证，仅后端使用 |
| `PAYPAL_WEBHOOK_ID` | 该应用下与回调 URL 对应的 Webhook ID |
| `PAYPAL_ENABLED` | 仅精确值 `true` 开放新测试订单，默认关闭 |

建议订阅以下事件。无须全选。

- `CHECKOUT.ORDER.APPROVED`、`CHECKOUT.ORDER.COMPLETED`
- `PAYMENT.CAPTURE.COMPLETED`、`PAYMENT.CAPTURE.PENDING`、`PAYMENT.CAPTURE.DENIED`、`PAYMENT.CAPTURE.REFUNDED`、`PAYMENT.CAPTURE.REVERSED`
- `BILLING.SUBSCRIPTION.CREATED`、`BILLING.SUBSCRIPTION.ACTIVATED`、`BILLING.SUBSCRIPTION.UPDATED`、`BILLING.SUBSCRIPTION.SUSPENDED`、`BILLING.SUBSCRIPTION.CANCELLED`、`BILLING.SUBSCRIPTION.EXPIRED`、`BILLING.SUBSCRIPTION.PAYMENT.FAILED`
- `PAYMENT.SALE.COMPLETED`、`PAYMENT.SALE.REFUNDED`、`PAYMENT.SALE.REVERSED`

### 验收

- 用管理员账号登录主站 `/account/billing`，确认沙箱标志。账单页仅列最近 20 笔购买记录。点击右上角 Plans & credits 进入 `/account/billing/plans`，选择 Build，用 PayPal Developer 提供的独立 Sandbox Personal 买家登录批准。支付完成后应回到账单页并看到一笔 $29 的记录，二级页应显示 2,000 模拟积分。付款确认延迟时可点 Check status。核对 PayPal Webhook 投递记录和管理台交易。模拟器事件无法替代同一应用的实际沙箱订单。
- 加购 500 积分，确认新增一笔 $7 交易。重发同一通知，余额不应重复增长。取消续费后已付周期保留。测试 Maintain 时每月包含 0 积分。只允许一个进行中的订阅和一个未结算积分包。放弃未批准的沙箱订阅后如旧链接获批，后端会在对账时终止该协议。
- 在沙箱卖家端发起退款，回到账单页核对。全额退款撤销剩余额度，部分退款暂停对应余额，等待核对。模拟余额按已知成功调用的时间重算，月度积分优先。已消费部分不追扣其他包。正式额度、站点和预约不受影响。
- 关闭新购时保留原 Sandbox 应用和 Webhook 凭证，已订阅项目仍需主动取消。后台继续对账、接收退款。切换 Client ID 会隔离历史钱包，切换前应先处理旧订阅。

### 接口及边界

`GET /api/v1/billing/overview` 对符合条件的管理员附带 `paypal_sandbox`，字段见 [只读契约](../contracts/billing.openapi.json)。公开目录始终保持两档月付和四个积分包。以下写接口均为 JSON。

| 路径 | 身份与请求 | 成功结果 |
| --- | --- | --- |
| `POST /api/v1/billing/paypal/checkout` | 商家会话、管理员角色、同源 CSRF。仅接受目录价格或积分包 `item_id` 和 UUID v4 `request_key`，重试使用原键 | 200，返回沙箱 `approval_url` |
| `POST /api/v1/billing/paypal/manage` | 同上。本人 `checkout_id` 和 `action`，支持 sync、discard、cancel | 204，再读概览 |
| `POST /api/v1/billing/paypal/webhook` | PayPal 原始事件和五个签名头。以配置的 Webhook ID 向官方沙箱验签，重新查询订单或协议和交易 | 204，暂时未能对账时返回 503 等待重试 |

浏览器返回只触发查单。服务端核对交易归属、状态、USD 和整数美分，按应用和交易号去重。凭证不齐时状态为 missing_configuration，关闭时为 disabled，Live 配置齐全且开关打开时为 pending_integration。正式上线仍需单独完成真实收款、正式权益和额度限制、税费、换档、退款与存量商户过渡规则。
