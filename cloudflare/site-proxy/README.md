# 商家自定义域名部署

本功能保留 Railway Backend / Sites 和 PostgreSQL。Worker 仅转发；不部署生成代码，不把管理 API 暴露在商家域名。

## 当前范围

每餐厅一个自定义 hostname。推荐 www 或其他子域名；首版严格检查公开 CNAME 链，因此商家使用 Cloudflare DNS 时应选 DNS only。不支持被代理隐藏的 CNAME、裸域名 flattening 或通配符。平台 `/s/:slug` 网址和邮件里的平台 `/r/:token` 管理链接保留。自定义官网根路径为 `/`，图片和预约继续使用同域 `/s/:slug/...`。

连接状态与网站发布独立：域名验证成功不等于已有发布版本。未发布、停用餐厅和未验证域名均返回 404。

## 部署顺序（本次提交不执行线上步骤）

1. 正常备份数据库，由迁移 owner 运行追加迁移 `029_website_domains.sql`。项目 migrate runner 会按其清单执行未应用迁移，不重新初始化生产库，不修改既有迁移。
2. 部署 Backend / Sites 新代码，先保持 `CUSTOM_DOMAINS_ENABLED=false`；已有站点按原方式验证可用。
3. 为 Backend / Sites 配置下表，并开启开关。Sites 需要稳定的、Railway 已接受且 HTTPS 正常的公开域名。Worker 的 SITE_ORIGIN 必须与两服务的 SITE_PUBLIC_ORIGIN 完全相同，不指向 customers / fallback，以免回环。
4. 部署 Worker，完成 secrets 后再配路由。可以用 `npx wrangler deploy --config cloudflare/site-proxy/wrangler.jsonc`；固定并审核部署时使用的 Wrangler 版本。也可在 Cloudflare 控制台部署同目录 worker.mjs。
5. 用一个可控测试域名，从产品完成 TXT 验证、证书验证、CNAME 切换，实测首页、图片、订位、邮件、统计、解绑。
6. 真实验收通过后再向商家开放。

## Railway 环境变量

| 变量 | Backend | Sites |
| --- | --- | --- |
| CUSTOM_DOMAINS_ENABLED | true | true |
| CUSTOM_DOMAIN_PLATFORM_DOMAIN | tablefolk.work | tablefolk.work |
| CUSTOM_DOMAIN_CNAME_TARGET | customers.tablefolk.work | customers.tablefolk.work |
| CLOUDFLARE_ZONE_ID | tablefolk.work 的 Zone ID | 同左 |
| CLOUDFLARE_API_TOKEN | 仅该 zone 的 SSL and Certificates Edit token | 不配置 |
| SITE_PROXY_SECRET | 安全随机生成的 32 bytes，小写 hex（64 字符） | 同一值 |
| SITE_HOSTED_ENABLED | true | true |
| SITE_PUBLIC_ORIGIN | 实际 Railway Sites HTTPS origin | 同左 |

Mail 继续使用原 SITE_PUBLIC_ORIGIN。Mail 不需要开启 CUSTOM_DOMAINS_ENABLED，不需要 Cloudflare token 或代理 secret。Secrets 不写入 Git、VITE 变量或日志。

Worker secrets：`SITE_ORIGIN`（上述 SITE_PUBLIC_ORIGIN）、`SITE_PROXY_SECRET`（同值）。Worker 不持有 Cloudflare API token、数据库或商家登录凭据。

## Cloudflare 配置

已准备的 DNS：AAAA `sites-fallback` → `100::`（Proxied）；CNAME `customers` → `sites-fallback.tablefolk.work`（Proxied）。Fallback Origin=`sites-fallback.tablefolk.work`，应为 Active。占位 AAAA 只有配好 Worker 路由才能工作。

推荐的 zone 路由：

| Route | Worker |
| --- | --- |
| `*/*` | tablefolk-site-proxy |
| `tablefolk.work/*` | None |
| `*.tablefolk.work/*` | None |
| `customers.tablefolk.work/*` | tablefolk-site-proxy |
| `sites-fallback.tablefolk.work/*` | tablefolk-site-proxy |

明确排除平台主域和子域，以免管理后台或源站被代理回自己。customers 特定路由优先于平台子域排除规则。保留既有更具体路由时，逐项检查优先级。不要给 Worker 的 SITE_ORIGIN 配 SaaS 转发路由。workers.dev 和预览 URL 默认关闭。

Worker 以固定 SITE_ORIGIN 建立 HTTPS 请求，Railway Host/SNI 使用该域名。商家域名放在 `x-tablefolk-host`；Sites 只有验证 64 字符 secret 后才读取此头，并且查数据库确认 active、归属和发布。Worker 删除访客伪造的转发头、认证头及 cookie，不跟随上游重定向，不缓存动态响应。Railway 公共端点依旧保留原平台站点访问，伪造商家头会被拒绝。

## 商家连接步骤

1. 网站发布区域展开 Custom domain，输入 hostname。
2. 添加 `_tablefolk.<hostname>` TXT，点击 Check connection。每个绑定生成新的随机所有权证明；CNAME 指向平台本身不构成认领权限。
3. 后端在验证后创建/恢复 Cloudflare Custom Hostname，返回 Cloudflare hostname / certificate 验证记录。可能需下次检查才能取得证书记录。
4. 按页面添加全部验证记录，Cloudflare TXT 验证流程负责证书签发。旧站迁移先等待 hostname 和 certificate active，再切 CNAME。
5. 将商家 CNAME 指到 customers.tablefolk.work（DNS only）。Cloudflare hostname、SSL、DNS 和专属 TXT 都通过才启用。
6. 保留验证记录以供持续检查及证书续期；若服务商要求更新证书记录，页面显示最新值。

Backend 独立任务每分钟处理至多 5 条待检查记录，单条至少间隔 5 分钟；前端每 30 秒只读刷新，商家也可主动检查。任务不等待 AI 队列，错误保存为可见状态并重试。24 小时未成功复核的绑定停止解析，防止后台停机后无限期信任旧状态。部署规模增长时需提高吞吐或拆分队列，监控 oldest checked_at 和错误率。

解绑先将本地状态改为 deleting，再删除 Cloudflare 记录；提供方故障时立刻停止访问、保留解绑意图并自动重试。绑定 ID 防止旧页面删除新绑定；数据库唯一约束和 session advisory lock 防重复。数据库迁移及业务归属授权与现有服务保持一致。

## API

GET `/api/v1/restaurants/:restaurantId/website-domain` → `{available, domain}`。

POST 同路径 `/bind`，JSON `{hostname}`；`/check`、`/disconnect`，JSON `{id}`。写操作要求商家 owner session、平台 Origin 和 CSRF token，限流 10/min。绑定同 hostname 可重复，切换需先解绑。域名地址单独展示，不改变现有 publication API 的平台地址契约。

## 验证

Node 22.12–22.x；运行 backend typecheck/build，frontend build，后端 website-domains / hosted-sites / hosted-reservation 等真实本地 PostgreSQL 测试，以及 `node --test cloudflare/site-proxy/worker.test.mjs`。测试使用替身 Cloudflare/DNS，不会创建真实 hostname 或发送真实邮件。云端证书签发、Worker 路由、Railway 转发和真实收信仍必须部署后验收。
