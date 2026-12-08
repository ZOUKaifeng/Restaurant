# Table Folk

AI 餐厅建站与订桌平台。

商家上传菜单、图片和餐厅资料，由 Agent 引导补齐信息，生成可预览、可发布的餐厅 HTML 网站。商家统一登录平台管理预订和查看访问数据。

## 当前状态

已确认并开始实现：React＋Vite＋TypeScript 前端，Fastify＋TypeScript 后端，PostgreSQL 16／17，邮箱密码与安全 Cookie 会话。本地开发仍用PG16；Supabase空生产库为PG17.12，尚未切换本地开发连接。

当前已落地商家账户、餐厅草稿、素材上传管理及 DeepSeek V4.1 Flash 网页引导/生成、隔离预览与本地版本发布回滚，使用真实 PostgreSQL 与私有文件存储；不是模拟登录或假模型生成。菜单JPG/PNG可直接发送给同一多模态大模型识别（不接独立OCR），获得可编辑、可人工确认的菜单草稿；确认内容可进入下一次网页生成。顾客订位后端及平台表单、匿名统计后端已实现；商家Reservations管理页与Analytics看板已接真实接口、通过非浏览器工程校验，待用户手动验收；正式平台二级域名/云端发布、自定义域名尚未完成。

素材功能入口：登录 → 选择餐厅 → **菜单与图片**。支持PDF/JPG/PNG上传、列表、授权查看/下载和二次确认删除。见[功能与手动测试说明](outputs/菜单与图片上传-功能与测试说明.html)及[素材OpenAPI](backend/contracts/assets.openapi.json)。

**尚未对真实商家开放生产服务：** SMTP、正式域名与部署、正式条款/隐私内容和告警均未完成。邮箱验证/改密任务真实落入outbox，但缺少发送服务时不会假称邮件已送达；自动化测试通过仅表示当前本地闭环已验证。

## Railway 发布候选（2026-11-23）

发布分支为 `railway-deploy`，不合并 `main`。已通过暂存候选的干净安装、两端类型/构建、517项后端PG16回归、711项前端非浏览器检查及625项静态契约检查；推送与远程CI以分支实际结果为准。**当前未达到云端生产就绪（cloud-ready），不代表服务已上线。**

- **提交范围：**源码、依赖清单/锁文件、迁移、部署配置及本次文档；排除私有配置、凭据、Demo和临时文件。现有未跟踪 `outputs/` 报告即使标称脱敏也不新增提交，避免公开真实用量、账号元数据或演示链接；基线已跟踪报告保持原样。唯一允许新增的报告见本节末尾，由主任务创建。
- **Frontend：**Railway Root Directory设为仓库根 `/`，Docker构建上下文也为仓库根（前端依赖后端类型）；设置 `RAILWAY_DOCKERFILE_PATH=frontend/Dockerfile`，清空 Build Command / Start Command 覆盖项。运行时设 `BACKEND_UPSTREAM=${{backend.RAILWAY_PRIVATE_DOMAIN}}:4000`、`PORT=8080`，健康检查 `/healthz`；私网地址和凭据不放进 `VITE_*` 浏览器构建变量。
- **Backend：**Root Directory设为 `/backend`，自动识别该目录的 `Dockerfile`；清除遗留 Railpack Build Command，Start Command留空采用镜像默认，或使用 `npm start`。设置 `HOST=::`、`PORT=4000`，健康检查 `/api/v1/health/ready`。
- **Mail worker：**同样使用 `/backend` 根目录及其Dockerfile，Start Command改为 `npm run mail:start`；与Backend共用 `TOKEN_PEPPER`、`CURSOR_SECRET`、`OUTBOX_ENCRYPTION_KEY`、数据库CA/应用账号及邮件发送配置（Railway Trial用下方Postmark HTTPS）。worker无HTTP服务，不配置HTTP健康检查；Frontend、Backend、Mail均须常驻，关闭睡眠。
- **生产配置：**`APP_ORIGIN` 必须是实际Frontend的HTTPS Origin，不是Backend地址或示例地址；认证邮件链接配置完成后才能实际测试。数据库CA采用 `DATABASE_SSL_CA` 内联PEM，不同时配置 `DATABASE_SSL_CA_FILE`。服务启动不自动迁移；迁移另用独立受控角色，应用不得使用超级用户角色。
- **公开站点：**新增共享Sites托管发布，`SITE_HOSTED_ENABLED`默认false，生产只有显式开启并配置独立HTTPS `SITE_PUBLIC_ORIGIN`后才可发布；关闭时仍unconfigured。实际域名与DNS尚待用户绑定，不将 `https://sites.tablefolk.work` 或其他示例当现有可用网址。部署需先追加015迁移，详见下方站内托管发布。
- **上线门禁：**当前 `trustProxy=false`，代理后的客户端限流可能聚合到代理地址；开放真实流量前必须完成受信代理范围与客户端IP/限流复核，不能直接信任任意转发头。云端邮件、对象存储方案仅已接受，尚未交付或实测；Frontend与Backend可独立更新，但须核验接口兼容及正常回滚。
- **CI与配置方式：**GitHub CI增加检查及前后端Docker构建，不执行Railway部署、不注入生产密钥；Linux镜像和远程CI结果仍待主任务补记。按当前官方说明，Config as Code的legacy配置已弃用，过渡期至2026-12-01；本候选选择Docker＋控制台最小配置，不新增legacy TOML文件。

发布分支交付记录：[Railway发布分支交付](outputs/Table-Folk-Railway发布分支交付-2026-11-23.html)（不包含生产凭据或真实账号用量快照）。

## 压缩链路中的版本响应（2026-12-08）

- 云端餐厅详情成功响应可能携带弱 HTTP `ETag: W/"restaurant-...-v1"`；仅凭 gzip 不判定是哪层改写。创建事务可能已成功，不把前端 `ETAG_INVALID` 当作保存失败重新建店。
- Backend 对餐厅／营业时间／素材成功版本响应同时发送 `X-Resource-ETag`，值为源站现有强版本令牌。Frontend 优先验证此头与资源ID、revision一致；若HTTP ETag仍在，它只能是同值强或弱标签。非法或互相冲突的头一律拒绝；只有新头缺失时兼容旧后端的真实强HTTP ETag，弱标签单独不授权写入。
- 保存与素材删除原样发送已验证的源站强令牌至 `If-Match`，服务端身份／归属／锁／过期版本412保护保持不变。不得删除 `W/`、用响应体补造令牌、忽略版本检查或自动重放写请求。
- 更新顺序为 Backend → Frontend；本补丁无需数据库迁移、环境变量、密钥或Caddy修改。Sites/Mail无需因本补丁更新。已建餐厅保留，部署后重新读取详情与营业时间，再由用户验证工作区打开、保存及陈旧版本冲突。

## 站内托管发布（2026-11-30）

Cloudflare for SaaS／商家自有域名留到后续，不改变现有Railway管理平台或Supabase认证方式。本批实现独立Sites origin上的共享 `/s/:slug` 官网、媒体、订位及管理链接；生成HTML不与后台同源，不放宽CSP／sandbox。

- **先迁移：**新增 `015_hosted_sites.sql` 仅扩展发布模式CHECK为local/hosted/unconfigured。001–014不改、现有发布和业务数据不回填或删除；正式云库仍需单独授权后由受控owner执行追加迁移。不能重跑空生产初始化脚本去升级已有数据；应用启动不自动迁移、不使用owner。
- **Sites服务：**Railway新增独立Sites，Root Directory `/backend`，复用现有Dockerfile，Start Command `npm run sites:start`；`SITE_HOST=::`、`SITE_PORT=4174`、`PORT=4174`，Public Networking目标端口4174，健康检查 `/health/ready`。托管模式下 `PORT` 与 `SITE_PORT` 不一致会拒绝启动（Railway把流量和健康检查都发到 `$PORT`）。可先用Railway生成的正式HTTPS域名，不必等商家域名。普通Host只接受配置域名，Railway专用 `healthcheck.railway.app` 仅可访问GET/HEAD ready，不开放餐厅路由；健康检查不占访客限流桶。
- **访客限流：**托管模式按Railway官方文档的 `X-Real-IP`（仅当是合法IP）区分访客，否则退回连接地址；`trustProxy` 仍为false，任何转发头都不影响Host、协议或权限判断。若Sites前面再加Cloudflare等代理，须重新确认真实访客IP来源。
- **邮件链接：**订位邮件里的查看/取消链接只使用经校验的站点origin；Mail未配置托管站点时邮件不含链接（只提示使用确认邮件），不会把localhost或后台地址发给顾客。
- **共享引用：**Sites与Backend/Mail使用同一应用DB连接及CA、APP_ORIGIN、TOKEN_PEPPER、CURSOR_SECRET、OUTBOX_ENCRYPTION_KEY；Sites使用自己的最小私有S3读取凭据。Sites入口只排队通知，不要求Postmark/SMTP或DeepSeek密钥，不复制owner、模型或发信供应商秘密。
- **启用配置：**Sites、Backend、Mail使用一致的 `SITE_PUBLIC_ORIGIN`（实际独立HTTPS origin）和 `SITE_HOSTED_ENABLED=true`。Sites就绪前不要在Backend开启发布。localhost、本机IP、后台同源、任意请求Host均不能作为hosted站点来源。Backend原PORT4000/HOST、Frontend PORT8080和上游不改；Mail保持Postmark及原密钥。
- **推荐部署顺序：**最新CI通过→授权追加015→新Sites部署并验证域名/HTTPS/ready→Backend更新并开启托管配置→新Frontend部署（旧前端不认识hosted模式）→Mail同步站点来源。具体DNS记录从Railway控制台取得，不猜CNAME/TXT值、不自动更改域名。直接域名接入先覆盖指定平台域，商家域名绑定不在本批。
- **发布／回滚：**hosted新发布要求真实会话、CSRF、版本归属与审核/hash/revision；首次slug唯一，后续不可更名。旧local发布不会因开启hosted自动曝光，须商家显式重新发布；历史回滚只移动指针，不将旧菜单写回当前资料。幂等旧回执仍按原记录返回，当前状态另外读取，不拿旧回执冒充当前线上版本。
- **订位安全：**网页与公开JSON API统一检查当前模式、发布、店主/餐厅状态和素材完整性；新入单锁内再次核验开关/隐私版本/营业时段及当前网站版本，写真实website_version_id。顾客仍匿名、申请pending、不收订金、不自动排桌。旧合法管理令牌不因官网临时下线而消失，取消仍显式POST并校验撤销／过期。
- **验收与剩余门禁：**本地/CI通过不代表已部署或真实S3／邮箱／域名验收。先用隔离验收环境和指定餐厅，验证官网图片、订位、商家处理、顾客收信管理、统计和内容更新回滚。当前保 `trustProxy=false`，Railway代理IP下限流可能聚合；正式外部流量前必须复核受信代理和客户端IP，不直接信任任意转发头。备份恢复、正式条款、Cloudflare自定义域名和付款权益均不因此完成。

## Postmark HTTPS事务邮件（2026-11-24）

Railway官方限制：Free/Trial/Hobby不允许SMTP出站。保留同一Postmark账号、已验证域名、邮件队列及模板，选择 `EMAIL_MODE=postmark` 通过固定 `https://api.postmarkapp.com/email` 发信，不是更改SMTP端口。

- **mail变量：**`EMAIL_MODE=postmark`、`POSTMARK_SERVER_TOKEN`为该Postmark Server的私有API Token（非SMTP Access/Secret、非Account Token、非POSTMARK_API_TEST），`SMTP_FROM`仍为已验证域名发件地址。沿用 `SMTP_FROM` 是配置兼容，HTTPS模式不使用SMTP_HOST/PORT/USER/PASS。
- **其他引用不变：**mail继续引用backend的应用DB、CA、APP_ORIGIN、TOKEN_PEPPER、CURSOR_SECRET、OUTBOX_ENCRYPTION_KEY、当前共用配置所需S3元数据与SITE_PUBLIC_ORIGIN；不重新生成密钥，不复制数据库owner/管理员连接或模型/存储秘密。
- **上线顺序：**先从最新发布提交重建mail，保留backend现有smtp配置也可运行，因为它仅入队。mail就绪日志应为 `[postmark]`。如统一修改backend为postmark，它也必须配置Server Token；不要只把共享EMAIL_MODE改掉但遗漏凭据。
- **发送保护：**每个任务只调用一次HTTPS接口，不跟随重定向、不回退SMTP、不盲目重试；20秒总超时、响应16KiB上限，只有HTTP200＋ErrorCode=0＋有效MessageID才记accepted。accepted只是提供方接受，不等于实际收件箱送达。验证链接不启用点击/打开跟踪。
- **失败排查：**固定 `POSTMARK_AUTH_REJECTED`、`POSTMARK_ACCOUNT_NOT_APPROVED`、`POSTMARK_RECIPIENT_INACTIVE`、`POSTMARK_STREAM_REJECTED`、`POSTMARK_REQUEST_REJECTED`、`POSTMARK_RATE_LIMITED` 供查状态；不输出个人邮箱/密码/完整供应商响应。网络超时、失联或成功后落库失败仍为 `DELIVERY_UNKNOWN`，不会自动重排。
- **真实验收：**旧SMTP失败记录保留。配置新通道后，用户正常“重发验证邮件”一次创建新令牌并撤销旧令牌，不重新注册，不改数据库旧任务为queued；确认Postmark Activity/收件箱/链接验证与登录实际成功。发信权限、额度及域名验证仍需Postmark批准，不绕过抑制名单。
- **当前边界：**本轮代码切换不等于已部署、已经提供私有Server Token、真实邮件已送达或全部生产验收完成；main保持不合并，自动部署关闭。

## 注册验证与继续登录（2026-11-27）

- 注册或申请验证邮件后的界面仅显示 **Check your email / Open the verification link to continue.**，保留重发入口，不重复说明受理/送达/未登录等后台状态；找回密码显示对应的重置链接提示，仍不谎称已送达。
- 邮件链接仍只打开页面。用户明确点击 **Verify and continue**，新前端提交 `continue_session=true`；后端检查原注册浏览器的独立HttpOnly签名证明、同源/CSRF、邮箱与当前密码凭据摘要、令牌未使用/未过期/未撤销，再原子验证并建立安全Cookie会话，前端直接进入 `/app`，不保留明文密码。
- 注册证明绑定用户/验证令牌，最长24小时；只有原来持有有效证明的浏览器申请重发才可续绑新令牌，不延长原期限。匿名重发、跨浏览器或旧版注册无证明时，仍能正常验证，但只返回204，提示 **Email verified. Sign in to continue.**。不为已有旧注册补发登录权。
- 已消费令牌不会建立第二个会话；当前已有同账号有效会话可继续，当前已有其他账号会话不自动切换。新旧邮箱注册均返回中性受理及同形证明，不改既有密码。旧前端不传该标志仍维持204接口兼容。
- **发布顺序：**等待该提交CI通过，先更新Backend，再Frontend，最后Mail同步按钮文案；无需数据库迁移、无新增环境变量，不更换密钥。这里不是只更新mail：自动登录属于Backend/Frontend接口改动。旧邮件原链接仍可用，不自动重发。
- **验收：**用户在同一浏览器新注册→收信→手动确认→自动进入后台；跨浏览器正常验证后需登录，过期或撤销链接不能登录，已有其他账号不被替换。工程检查不替代用户浏览器/实际收信验收。

## Supabase数据库托管（2026-11-19）

- 已从终端初始化TABLEFOLK／Oregon的PG17.12空库，完成001–014迁移；38张项目表（含迁移表），只有必要套餐／价格目录，无商家业务数据。无需用户复制SQL。
- 应用／迁移账号分开，低权限和Session锁验证通过，客户端使用完整CA／主机名校验；私有配置`backend/.env.supabase.local`不提交。本地PG16、账号和开发连接未切到云端。
- PG16／17各514项完整回归、另1项恢复规范化单测、38表一致快照恢复及结构／ACL核验通过。期间独立测试积分工作改变了本地quota／迁移记录，未导入云库；不能宣称全部本地表毫无变化。
- **仍待完成：**关闭不用的Data API、强制SSL并复核pooler内部段（当前未报告SSL）、网络来源限制和Supabase自动备份套餐。管理项可控制台或另行授权的Management API处理，数据库密码不是管理授权。后端、域名、对象存储、SMTP未因此部署。
- 数据库验收报告（本地验收记录，不随发布分支公开） · 脱敏验收JSON（本地验收记录，不随发布分支公开）。后续只读复核入口：`npm --prefix backend run db:verify:supabase`；生产云库不运行清库式自动测试。

用户已同意按业务闭环推进：先确定关键接口与技术栈，建设生产底座，逐模块接通真实前后端；不先批量实现所有表的通用 CRUD。

开发清单：[TODO.md](TODO.md)。当前账户、建店、资料/周营业时间的接口及页面已接通真实数据库；实时进度及未通过的生产验收仍逐项保留。详见[账户与餐厅闭环验收报告](outputs/商家账户与餐厅闭环验收-2026-11-14.html)。

- [首个接口契约说明](outputs/商家账户与餐厅接口契约-v0.1.md)：14条路径、17个操作、固定输入输出、鉴权及并发规则。
- [OpenAPI 3.1契约](backend/contracts/merchant-core.openapi.json)：机器可读，可供后续生成类型与接口文档。
- [静态契约检查脚本](backend/scripts/validate-contract.mjs)：运行 `node backend/scripts/validate-contract.mjs`，无需安装依赖；不代替真实后端验收。

## Table Folk 正式前端改版（第一批）

- 正式管理前端 `https://localhost:5173/` 现在是英文产品首页，不再直接显示登录表单；`/examples` 为虚构官网样例，彩色AI摄影明确标注，示例不写业务数据。
- 首页的官网/手机效果是静态设计插图，不再提供“Explore the example / Explore website”这类看起来可点却无实际交互的入口；首页四张案例卡也不可点，需要完整查看与手机切换请进入 `/examples`。
- 官网案例现为四种独立设计：Marlow编辑双栏、Forma橙色大字餐牌、June满屏深色烛光晚餐、Miso Room日式极简侧导航。各有独立彩色主图；视觉对比（本地验收记录，不随发布分支公开）为静态快照。
- `/auth/login` 等认证页已重做；登录后进入 `/app` 的真实餐厅列表及新管理框架，`/account/sessions` 管理全设备会话。
- React＋Vite＋TypeScript，不嵌入临时Demo、不采用模拟账户。旧工作区继续可用，内部模块的视觉与英文化留第二批；商家预订管理和统计看板现已接入。
- 工程检查：`npm --prefix frontend run typecheck`、`npm --prefix frontend run build`，以及 `node --test frontend/test/table-folk.test.mjs`（18项无浏览器检查，包含首页动效/无假入口、四种官网布局及标签引用校验）；`node --test frontend/test/operations.test.mjs`（176项商家客户端、统计口径、SSR及暂停/重试/路由工程检查）。旧浏览器验收脚本只同步选择器，本轮未运行，不代用户手测。
- 交付：第一批说明（本地验收记录，不随发布分支公开）。商标与域名完整清查、真实SMTP和公网部署仍未完成；本轮未提交Git或删除旧Demo。

## 商家订位与统计管理页面（2026-11-17）

- `/app/reservations`：选择餐厅后查看、筛选和处理真实订位，查询历史及编辑订位设置。
- `/app/analytics`：真实流量与订位指标，含日期/环境筛选、创建日/预约日双口径、趋势及原始历史时区表。
- 保留原账号认证、餐厅选择、脏稿离开确认和会话暂停；未知写操作不自动重放。只做工程验证，用户手动界面验收仍待完成。
- 本轮页面与检查说明（本地验收记录，不随发布分支公开）。不改后端/数据库，不提交Git；邮件、公网、顾客账号及订阅不因此完成。

## 商业化第一批：统一 Token 计量（2026-11-18）

- 按数据库与接口方案 v3（本地验收记录，不随发布分支公开）逐批实施；本批新增 `010_ai_metering`：`billing_accounts`、`ai_model_calls`、`ai_quota_periods`、`ai_quota_ledger`。一个商家账号一个计量账户，多家餐厅共享，不另建每店订阅或后台。
- 菜单识别、需求对话、网页生成均写真实逐调用用量；有效输入/输出/总 Token 必须一致，未知为 `NULL`，不会填零。保留 007 生成用量展示，统一统计只按新账本一次计数；旧逐调用导入明确标记，不追扣历史。
- `/account/usage` 为真实英文 **Credit usage** 页：2026-11-19改为全部显示积分，当前观察展示换算100 Token=1积分、精确到0.01积分；总量/分组/输入输出/历史摘要都换算，后台原始计量不改，未知不算零，不将换算当已扣费。顶栏改为Credits left，未授额仍显示Not configured。账号全量与餐厅/功能/来源/UTC日期筛选分开，支持调用分页；旧累计摘要单列，不伪造精确旧调用。新版只读积分预览（本地验收记录，不随发布分支公开）。账户读接口为 `/api/v1/billing/account`，用量接口为 `/api/v1/ai/usage` 及 `/calls`；[契约](backend/contracts/ai-usage.openapi.json)。
- 用量页视觉已与正式管理页统一：标题/留白/字体、灰细线、黑主按钮、顶端单组共享指标；重复指标改简短筛选摘要，计量说明/历史聚合/调用ID按需展开。375项前端非浏览器检查与构建通过，用户手验仍未代做。当前只读视觉预览（本地验收记录，不随发布分支公开）读取真实本地账号调用，不替代正式应用。
- 当前仍是 `observation`、支付关闭、无全局硬配额。未配置账号的余额为 `NULL`，不是0或无限；只有明确登记的测试账号才会通过真实追加账本显示/消费测试积分，商家不能自行充值或改余额。2026-11-19为原示例账号显式授予当前UTC自然月10,000测试积分，登记后新live调用按真实输入＋输出消费，未知用量不猜测，历史不追扣、月底到期、不自动续发；`013_calendar_test_credits`＋`014_calendar_credit_guards`未开通付费套餐。顶栏余额、Usage本月汇总及Billing已读真实投影。实际测试余额预览（本地验收记录，不随发布分支公开）。
- 已发出的调用在取消/撤权后仍按原来源记录；重启时核对失联调用，标未知而非零，原 runner 迟到仅补账，不恢复任务。真实 provider 的完整请求在开始记账前完成本地预检。
- 16:08商业方案更新为59/99/199三档持续套餐，年付分别413/693/1393（按月价×7、服务12个月），199不限量，首批种子39.90/月享199完整权益；不再把59写成99体验折扣。详见三档套餐与积分实施方案 v5（本地验收记录，不随发布分支公开）。建议100 Token=1积分、有限档每服务月1000/10000积分；年付按月发放、种子锁价/名额、换档、托管站点数等仍需确认。011已落地价目草案与页面，仍未激活积分门禁或支付。
- 共创是收集商家使用反馈、优化平台产品，不是为商家定制开发；v3定制协议/交付事项/商家验收已被15:13澄清替代。PayPal已于15:35被选为收款服务，不再沿v4优先Paddle建议；实际主体审核、税务、真实邮件与公网尚未完成。
- 修订清单与中国内地主体收款方案 v4（本地验收记录，不随发布分支公开）：共创资格与产品反馈分开，替代旧定制方案。收款主体已确认中国内地，具体公司/个体户/个人形式待确认；优先评估Paddle审核/结算，PayPal中国企业订阅作为备选。Lemon Squeezy内地银行结算未列支持，PayPal路径需核实；Airwallex当前官方内地FAQ不支持其套餐收单，不能把全球收款账户当直接订阅收单。均未获准或接入。
- 工程入口：`npm --prefix backend test`（固定独立测试库串行）、`node --test frontend/test/usage.test.mjs`、前后端类型及构建。365项后端单元/真实PG、374项前端非浏览器检查及两端类型/构建通过；浏览器仍由用户自行验收。第一批交付说明（本地验收记录，不随发布分支公开）。

## 商业化第二批：套餐目录与账号账单（011）

- 用户已确认 **套餐含积分，有限档可另买积分**：59/99/199常规套餐及413/693/1393年价；种子39.90月报价关联同Unlimited权益，不将积分当现金钱包。
- `011_billing_catalog` 新增套餐版本、月年价格版本、积分包版本、种子资格授予、账号订阅五表。已种3个权益草案及7个价格草案；未确认托管范围/发放规则/种子期限不得激活。积分包售价未指定，因此没有虚构积分包、订阅、资格或赠额。
- 正式 `/pricing` 提供Monthly/Yearly切换与真实数据库价格；`/account/billing` 提供本人账单状态及Pricing/Usage入口。公开目录不等待me；私有概览锁内认证、切账号或失效撤下旧数据。
- 实际接口：`GET /api/v1/billing/catalog`、`GET /api/v1/billing/overview`；[OpenAPI](backend/contracts/billing.openapi.json)。原 `/billing/account` 与观察用量接口保持兼容，缺失/退役报价正常展示不可购买，不伪造价格。
- **当前仍未收费：**支付固定关闭、积分尚未授予/预留/结算；Billing的订阅记录不是付款证明，NULL余额不是0或无限。PayPal购买/回执/交易账、自动续费/退款、真正Unlimited门禁调整和共创反馈仍待后续；无AI内容更新已由下方012实现，但旧源码兼容限制明确保留。
- 394项后端单元/真实隔离PG、507项前端非浏览器检查和两端构建通过；开发追加迁移前备份，原27张业务表摘要不变。用户手验未代做，未提交Git。真实目录月年切换预览与交付说明（本地验收记录，不随发布分支公开）。

## 网站工作台与无AI内容更新（2026-11-19，012）

- 正式入口：登录 → 选择餐厅 → **Website**。已有发布版默认预览发布版，无发布取最近草稿；Content / AI design双入口，桌面左编辑右预览，手机Editor / Preview切换。内容分类、技术详情及历史按需展开，订位设置回Reservations。
- `012_website_content`新增不可变版本源码和内容幂等动作。新生成原子保存实际HTML组件源码/CSS；Content沿用同一源码，组合保存资料/营业段/人工确认菜单并确定性重编译，不调用模型、不创建AI任务或扣量。新候选先核对再发布，原版与发布指针不自动覆盖。
- 已接真实 `GET …/website/workbench`、`POST …/website/content-previews`、版本分页/按ID、隔离预览和增强发布校验；[OpenAPI](backend/contracts/website-content.openapi.json)。保存候选差异可从基版快照恢复，发布绑定目标/hash/revision；来源和原key不会随选版或重试漂移。
- **旧稿兼容限制：**本机Chome的3个旧版dry-run检查未通过（v1不能精确重现，v2/v3存在固定事实），未强行回填、未改原HTML或调用AI重建。它们仍可预览/历史发布，不能宣称已支持无AI更新。新版也需可信源码及内容绑定；旧菜单图片/PDF不会随结构化菜价改变。
- 已取消20版本上限并加分页；30个AI任务/24h限制仍保留。AI design本批只精简创建新设计，基于旧稿局部AI修改留第二批。原工作区其他模块未全面英文化。
- 449项后端单元/真实隔离PG、559项前端非浏览器检查和两端类型/构建通过。开发迁移前备份，32原业务表条数与摘要完全不变；未执行真实模型或用户浏览器手验、未提交Git。交付与手验说明（本地验收记录，不随发布分支公开）。

## 代码目录与管理边界

当前使用同一个 Git 仓库，按目录分开管理前后端，不是拆成两个独立仓库。

```text
Restaurant/
├── backend/
│   ├── src/             Fastify、认证、餐厅、邮件worker
│   ├── migrations/      PostgreSQL迁移
│   ├── contracts/       OpenAPI契约
│   ├── scripts/         迁移、本地初始化、契约检查
│   ├── test/            真实PG集成、测试夹具、恢复检查
│   └── package.json     独立依赖与构建入口
├── frontend/
│   ├── src/             React账户和餐厅管理界面
│   ├── test/            浏览器联调测试
│   └── package.json     独立依赖与构建入口
├── .github/workflows/   类型、构建、契约和真实PG测试门禁
├── outputs/             报告和实际页面验收截图
├── TODO.md
└── README.md
```

前后端源码、依赖清单和构建入口分开；后端没有为每家商家生成独立业务服务器。生成网页保留不可变HTML/素材快照；本地只读站点使用独立4174端口，与管理平台隔离。正式公网域名与托管部署仍未完成。

后端静态检查可从仓库任意工作目录使用脚本路径运行，脚本按自身位置解析契约和文档，不依赖调用时的当前目录。

已明确的项目原则：

- 前后端分离，从首版采用真实数据库、完整商家注册认证与生产级配置。
- 平台本身与生成并上线的餐厅服务均需满足生产级要求。
- 首版字段与业务契约固定，商家不修改数据库结构。
- “订餐”指订桌订位，不是菜品订单或外卖。
- 商家在平台统一管理，不为每家餐厅生成独立后台。
- 首版不做自动容量和桌位分配；预订的人工确认流程仍是待确认建议。

## 网页生成与本地发布

登录 → 选择餐厅 → **网页生成**。输入自然语言与Agent对话，核对已有资料，最多选择8份已上传素材，确认公开使用后生成。模型采用官方 `deepseek-flash`（DeepSeek V4.1 Flash），密钥仅后端使用，不进入浏览器或仓库。

- 菜单原文件可查看/下载；菜单识图页可直接用视觉大模型读取JPG/PNG，人工确认的菜名、描述与原文价格才进入新网页。PDF视觉识别本轮不支持。
- 网页生成改用原生工具ReAct：读取能力/资料 → 自主Plan/TODO → 写HTML/CSS → 真实语法检查 → 错误反馈修复 → 检查通过完成。正常静态标签和现代CSS函数不再因过窄白名单失败。
- 固定餐厅事实与确认菜单由后端填充；运行隔离继续禁止模型脚本、任意外部资源和商家特权API。校验反馈具体文件/行/列/原因，组件展开后的最终HTML也检查结构。
- 商家照片视觉输入（2026-11-18）：在“菜单与图片”上传餐厅图片、菜品图片或Logo，再在“网页生成”选择素材并单独同意把选中照片发送DeepSeek。模型直接看到与素材ID绑定的缩图像素来安排主图/图库/Logo，不是菜单OCR；菜单原图和PDF不在此步骤外发，已确认菜单文字仍走原有链路。
- 图片最多8张，与其他素材共享选择数；原图读取后校验归属/权限/引用及摘要，在内存缩至长边1280px、JPEG每张最多160KiB，再直接进入原生工具模型请求。多轮仍可能重复计费，未调整累计用量观察模式。图片不写入工具轨迹或网页源码，实际网站用受控素材ID读取原素材。
- 旧任务/旧调用未携带 `image_vision_confirmed:true` 时保持原元数据生成路径，不会自动补外发授权；新界面选照片则须勾选独立授权。生成后仍先预览，商家显式发布；旧网页不自动变动。
- 照片视觉输入与展示说明（本地验收记录，不随发布分支公开）。291项后端单元/隔离PG与266项前端工程检查通过；本轮未调用真实付费模型，也未代用户做浏览器验收，需上传实际照片后生成预览核对效果。
- 用户要求先跑通并测量用量：当前观察模式取消累计token、模型调用/动作/稿次/修复轮次及总运行时长门禁；只按实际用量记录，不再用UTF-8输入预留误杀。单次模型请求保留75秒网络超时与16k输出窗口、静态文档大小和权限边界。费用持续累计，可手动停止；缺用量、超时、余额不足或撤权停止，不盲重试网络请求、不返回假模板。
- 007迁移保存每次模型调用的真实输入/输出/总tokens、耗时、已知/未知账单，取消后仍允许原调用迟到补账但不复活任务。短期租约由有效计费前授权检查续期，进程失联后按租约失败，不把租约变成总运行时长限制。
- 电脑/手机预览使用无同源权限的受限iframe；预览文档自包含，网页内菜单/联系方式锚点可点击跳转，切换尺寸从顶部重绘，大图缩略或降级为占位，可另开新窗口查看原图。选择版本并确认可发布到 `http://localhost:4174/s/<slug>`，可选择历史版本回滚。
- 当前网址仅本机可用，不是已上线的公网二级域名；订位后端已实现申请、商家处理、顾客管理链接与取消，公开站点订位表单已完成，商家预订管理界面已接入、待用户手验，真实邮件发送仍未完成；订阅表单未开放。真实云端托管/HTTPS/DNS仍须配置与验收。

最新用量与限制调整：[真实run token实测](outputs/网页生成-用量观察与实测报告.html)；预览锚点与尺寸切换修复：[网页预览修复说明](outputs/网页预览-锚点与尺寸切换修复说明.html)。用户实际餐厅的独立实测HTML只保留在被Git忽略的 `outputs/local-tests/`，未自动发布；代码及脱敏用量报告可以提交。

历史说明：[ReAct循环与接口能力](outputs/网页ReAct循环与接口能力-交付说明.html)、[给模型的真实能力契约](backend/contracts/website-agent-capabilities.json)、[原生工具真实模型样例](outputs/网页ReAct-真实模型样例.html)及[执行轨迹样例](outputs/网页ReAct-执行轨迹样例.json)。样例为明确虚构的工程验证，不代表真实餐厅，也未自动发布。

模型能力说明区分：已实现的商家账户/餐厅/素材/菜单/生成发布接口，只有平台能鉴权调用；模型拿到只读快照和虚拟草稿工具。顾客订位及商家统计后端已经实现，但商家看板已接真实统计接口，顾客账号及订阅仍未实现，不能宣称这两项已经接通，不把后台Cookie或私有API写进公开网页。

## 订位后端

订位按“申请待商家确认”实现：**提交不等于有位**，不做自动容量、桌位或拼桌分配。008迁移新增 `reservations`、`reservation_events`、`reservation_access_tokens`，并扩展邮件队列、审计枚举与餐厅订位字段权限。

- 商家：`GET/PATCH /api/v1/restaurants/:id/reservations/settings` 开启或停订、设置隐私说明版本；`GET /api/v1/restaurants/:id/reservations` 列表与详情；`POST .../:reservationId/decision` 确认或拒绝；`POST .../:reservationId/cancel` 取消。均需登录、CSRF与revision校验。
- 顾客：`POST /api/v1/public/restaurants/:slug/reservations` 提交申请，返回一次性的高熵管理令牌；凭令牌 `GET /api/v1/public/reservations/:token` 查看，`POST .../cancel` 取消。游客无需注册，不能凭邮箱或编号查询。
- 校验餐厅时区与营业段（含跨午夜）、`accepts_requests`、90天窗口、夏令时不存在或重复时间；人数1–20；不声称实时有位。
- 状态机 `pending → confirmed / declined / cancelled`，`confirmed → cancelled`；终态不可改；每次变更递增revision并写不可变事件。
- 通知邮件只在同一事务排队；SMTP未配置时不发送、不伪造成功。状态通知复用原管理链接，不轮换令牌，避免顾客失去查看入口。
- 生成网页新增固定 `<restaurant-reservation>` 组件：模型提示词与能力契约要求开启订位时必须显式写入且仅写一次；服务端在漏写时兜底补全。未开启订位时服务端不渲染该块，即使模型误写也不会出现“暂未开放”占位。生成页只放平台入口，不运行表单或脚本。
- 订位入口指向平台固定页面 `/s/<slug>/reserve`，使用同源表单提交；成功页给出 `/r/<token>` 管理链接，可查看状态和取消。只有该页面允许 `form-action 'self'`，生成网页仍保持沙箱与禁表单。
- 网页生成页新增“在线订位设置”：开关、给顾客的说明、隐私说明版本；保存会递增餐厅revision，需要重新核对网页生成确认。营业时间中至少要有一段勾选“此段允许申请”。
- 商家预订管理入口为 `/app/reservations`：选择餐厅后查看列表/详情、筛选分页、确认/拒绝/取消及英文订位设置。状态操作固定UUID/body，未知结果不会自动新建请求；设置PATCH仍使用共享revision并发保护，不假称支持后端幂等重放。真实发信和公网部署仍未完成。

详见[订位后端交付说明](outputs/订位后端-数据库与接口交付说明.html)。

## 匿名访问与订位指标后端

- 009迁移新增 `analytics_events`（只追加匿名事件）与 `analytics_daily`（按时区快照/口径可重算）。
- 站点成功GET记PV；订位按钮经 `/s/<slug>/go/reserve` 记录一次入口导航，303到原订位表单；表单成功GET单独计打开。HEAD、素材、顾客令牌页不计，不向模型或网页注入统计脚本。
- 后台来源、商家Cookie、已知机器人、预取、DNT/GPC与 `X-Analytics-Test: 1` 排除；本机其它访问只进 `local_test`，不冒充线上流量。不能保证识别所有伪装机器人或无标识的人工测试。
- 同源平台客户端可用 `POST /s/<slug>/events` 上报受控点击，需站点响应的签名上下文（15分钟）、UUID去重及精确Origin；只允许 `reservation_click`。纯静态页面实际走导航路径，不同时二次上报。
- `GET /api/v1/restaurants/:id/analytics?from=2026-11-01&to=2026-11-30&namespace=local_test` 返回归属隔离的流量日统计、订位创建日/预约日请求和人数、查询时各状态；不暴露联系方式、备注、令牌、IP或用户标识。没有数据的日不补行。
- UV与有效订阅数为不可用/NULL；订阅模块没做，不伪造0。订位指标包含全部餐厅记录，不随流量namespace过滤，不等于实际到店人数，不提供假转化率。
- `npm --prefix backend run analytics:rebuild -- <restaurantId> local_test <from> <to>` 精确重算该餐厅范围；重复执行不会重复累加原事件。
- 契约：[analytics.openapi.json](backend/contracts/analytics.openapi.json)；统计后端交付与验收（本地验收记录，不随发布分支公开）。商家看板入口 `/app/analytics` 已接真实日期/namespace筛选、趋势及原始分桶表，待用户手验；订阅/顾客账号、真实SMTP和公网部署未完成。

## 菜单图片直接交给大模型

登录 → 选择餐厅 → **菜单与图片**，将JPG/PNG按“菜单原文件”用途上传；点击“菜单图片交给大模型”或进入 **菜单识图**。

1. 选择1–4张本店菜单图片（每张≤10MiB、总计≤20MiB），明确同意发送给DeepSeek后识别。
2. 后端从私有存储读取、校验图片，以base64多模态输入送入 `deepseek-flash`；不接独立OCR、不给模型公开文件URL。
3. 结果保存为未确认草稿，包含分类、菜名、描述、价格原文、内部核对备注与不确定提示；模糊价格留空，不计算或猜测币种。
4. 人工修改并保存、核对确认。保存或再次识别会撤销当前确认；失败保留原菜单。
5. 到网页生成核查状态、确认后生成新版。只有确认菜单进入不可变快照，旧网页和已发布版本不会自动变化。

当前最多20分类/80菜品；PDF仍仅上传查看，不送进识图接口。菜单识别、Agent对话与网页生成共享每账号滚动24小时30次任务额度；明确发送图片会产生模型费用。网页模型不会收到内部核对备注或warnings。来源引用用于保留可追踪性，不允许直接删除成功识别任务引用的菜单图片。

见[功能与手动测试说明](outputs/菜单直接识图-功能与测试说明.html)、[合成输入图片](outputs/菜单识图-合成测试图片.png)与[真实模型结果](outputs/菜单识图-真实模型结果.json)。样例是工程测试，不是任意真实菜单准确率保证。

## 本地运行与检查

需要 Node.js 22.12–22.x、PostgreSQL 16 工具及 OpenSSL。独立源码使用相对导入，私有 `.env.local`、证书、数据库和任何密钥都不提交。

新克隆、没有依赖目录时，分别安装：

```sh
npm --prefix backend ci
npm --prefix frontend ci
```

当前机器的 `node_modules` 是通往隔离依赖目录的本地链接，不纳入 Git；不要对现有共享依赖链接执行会删除目录的清理操作。其它机器正常独立安装无需此链接。

专用本机数据库初始化（首次运行生成私有开发配置；不扫描或修改其它数据库集群）：

```sh
node backend/scripts/setup-local.mjs
npm --prefix backend run migrate
```

脚本默认查找 `/opt/homebrew/bin` 的 PostgreSQL 16；其它环境用 `PG_BIN_DIR` 指定真实工具目录。数据库只监听127.0.0.1:55439，开发库与测试库分开，应用与迁移角色分开；不启用trust认证。开发HTTPS证书为本地自签名证书，不安装全局信任、不能用作正式证书。

网页生成密钥放 `backend/.env.deepseek.local`，格式参见 `.env.example` 的DEEPSEEK配置；开发后端自动加载该私有文件。官方接口固定 `https://api.deepseek.com`，model固定 `deepseek-flash`。没有密钥时，读取已有网页版本仍可用，付费生成返回明确错误。

分别在三个终端启动：

```sh
npm --prefix backend run dev
npm --prefix frontend run dev
npm --prefix backend run sites:dev
```

打开 `https://localhost:5173`。后端只监听本机4000，前端代理 `/api`，浏览器使用Secure、HttpOnly、SameSite Cookie。`EMAIL_MODE=disabled`只排队不发信；没有SMTP时不能让普通新用户绕过邮箱验证。

检查与构建：

```sh
npm --prefix backend run contract
npm --prefix backend run typecheck
npm --prefix backend test
npm --prefix backend run build
npm --prefix frontend run build
```

后端测试必须使用专用真实测试库，启动前会核对库名/角色/端口，绝不清空开发库。浏览器测试需要已验证专用账户，通过私有环境提供 `E2E_EMAIL`、`E2E_PASSWORD`。`backend/test/prepare-ui.ts`仅用于指定本地测试环境，通过正常注册/验证接口准备夹具：它在测试代码中读取短期加密令牌，不是线上绕过入口，也不表示真实SMTP已验收。生产构建不包含test目录。

生产运行使用构建结果 `backend/dist/src/index.js`，由受控部署注入配置；必须启用并配置SMTP和HTTPS，不允许运行时回退模拟DB或disabled邮件。数据库迁移另用独立角色运行，应用拒绝超级用户/DDL角色。公开网站、正式证书、反向代理、邮件签名与备份告警等须完成对应部署验收后才可上线。

## 菜单与图片素材功能

- PDF仅作为菜单文件，最大20MiB/100页；JPG/PNG最大10MiB/2000万像素，单帧图片。
- 上传必须选择固定用途并声明有权使用。检测实际字节与MIME/扩展一致，不接受SVG/GIF/HTML、加密或已知主动内容PDF；这是技术检查，不是全面防病毒或版权认证。
- 图片会完整解码、旋转、重编码清除EXIF/GPS等元数据，保存的图片大小/摘要可能不同于本机原文件；PDF保留原始字节并只提供附件下载。
- 所有素材私有、按餐厅隔离；授权通过API读取，不返回storage_key或公开静态URL。
- 每店最多100份有效素材、200MiB；每进程同时最多2个文件传输，超出返回明确限流提示。
- 本地开发用真实私有文件目录；正式环境必须配置S3兼容私有对象存储。S3适配已写，真实账户/ACL/删除语义未验收，不把本地运行当作云端生产完成。
- 新增002素材/引用保护、003上传意图迁移，保持已执行001不变。对象写入前持久化意图；失败/崩溃用到期补偿和条件校验，不盲删不属于该上传的文件。
- 删除仅针对所选平台素材，不删除你本机原文件；引用中的素材禁止删除，墓碑不可复活。物理失败有内部补删状态。
- PDF结构解析移至独立短命进程，设5秒与96MiB JS堆预算；不能把JS堆限制声称为完整RSS隔离，正式运行仍需OS/容器限制与安全运维验收。

精确补偿清理有独立入口，不能用通配或全目录删除代替：

```sh
npm --prefix backend run assets:cleanup
```

部署时须配置受控定期执行与失败告警；本轮未安排云端定时任务。数据库备份不包含对象字节，正式恢复方案必须覆盖数据库与对象存储引用一致性。本轮没有接入AI图片/识别/生成，也没有替用户跑浏览器验收。

## 开发路线

1. **接口与技术方案**：确认当前模块的输入、权限、状态规则和技术选择。
2. **生产底座与账户**：真实数据库、迁移、认证、租户隔离，完成商家注册和餐厅资料闭环。
3. **菜单与素材**：上传、识别、修改、确认；受控素材和版本管理。
4. **预订与通知**：固定顾客组件、商家处理、游客授权和可靠邮件。人工确认规则仍需明确。
5. **Agent 与生成发布**：引导补资料、生成 HTML、预览隔离、批准发布和回滚；生成能力可提前小范围验证。
6. **看板、顾客账号与订阅**：准确指标、可选注册、按餐厅管理的营销同意及退订。
7. **双层上线验收**：分别验证平台与公开餐厅网站的完整流程、安全、故障和恢复。

每阶段都实现必要的后端接口、对应页面和测试，生产要求随模块落实，不以模拟数据版本代替真实业务。此前顾客可选注册和邮件订阅需求保留；人工确认、邮件群发、账号体验和域名等细节在相关模块前确认。

详细任务、依赖及验收见 [开发 TODO](TODO.md)。

## 报告目录

| 产物 | 内容 |
| --- | --- |
| [项目可行性分析](outputs/餐厅AI建站项目可行性分析.html) | 市场、竞品、预订集成、成本及验证建议 |
| [Popmenu 客群、卖点与收入核查](outputs/Popmenu客群卖点与收入核查.html) | 官方定位、收费逻辑、客户规模和收入披露边界 |
| [核心功能与双层生产级范围 v0.1](outputs/餐厅平台核心功能与双层生产级范围-v0.1.html) | 初版功能讨论稿；范围随后进一步收窄，具体以数据库报告中的当前范围为准 |
| [数据库字段设计 v1.0 · 阅读版](outputs/餐厅平台数据库字段设计报告-v1.0.html) | 7个数据域、28个逻辑实体的字段、关系、安全约束和统计口径 |
| [数据库字段设计 v1.0 · Markdown 原稿](outputs/餐厅平台数据库字段设计报告-v1.0.md) | 可在 GitHub 直接阅读和编辑的数据设计文档 |

HTML 文件可下载后在浏览器打开；数据库报告提供 Markdown 原稿以便在线阅读。报告中的设计建议、历史价格和第三方数据均需结合版本日期及限定条件理解。

## 文件范围

`outputs/` 保存正式报告，根目录 `TODO.md` 保存开发任务与验收。项目本地工作记录、凭据、临时处理文件和工具配置不纳入仓库。
