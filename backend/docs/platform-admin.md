# Table Folk 平台管理台

首版只读，和商家共用 Frontend、Backend、PostgreSQL。管理台有独立 HTML、Cookie 和会话。商家 Workspace 没有管理入口。没有接入 Cloudflare Access 或 MFA。当前只支持已验证、状态为 active、有密码且平台角色为 admin 的账号。

## 本机试用

1. 先确认本地配置指向开发库，使用原有迁移流程在 backend 目录执行 `npm run migrate`，应用到 `032_platform_traffic`。脚本会按顺序执行所有待处理迁移，请先核对目标和待处理版本。
2. 在商家端完成注册和邮箱验证，再按下方步骤授权。不会自动授予第一个注册用户或店主任何管理权限。
3. 分别在 backend 和 frontend 运行 `npm run dev`。本机开发环境使用项目已有的 HTTPS 证书和 `APP_ORIGIN=https://localhost:5173`，打开 [本地管理台](https://localhost:5173/admin)。无需另配域名。此路径仅用于本机开发。
4. 使用已授权账号的原邮箱和密码单独登录。管理台内没有注册、修改权限或重置密码入口。

## 授权与撤权

仅在受控的数据库管理连接中执行。先用已核实的账号邮箱查出唯一的 ID，核对状态和邮箱验证时间，再同时使用 ID 与小写邮箱限定目标。将下列占位值换成该账号的真实值。应用运行账号不能改 platform_role。

```sql
SELECT id, email_normalized, status, email_verified_at, platform_role
FROM users WHERE email_normalized = 'replace@example.invalid';
```

确认身份后执行授权，检查只返回一行。若返回零行，请先核对用户信息和当前角色。

```sql
UPDATE users
SET platform_role = 'admin', updated_at = now()
WHERE id = 'REPLACE_WITH_VERIFIED_USER_ID'
  AND email_normalized = 'replace@example.invalid'
  AND status = 'active' AND email_verified_at IS NOT NULL
  AND platform_role = 'none'
RETURNING id, email_normalized, platform_role;
```

撤权时使用以下语句，会同步撤销该账号已有的管理会话。

```sql
UPDATE users
SET platform_role = 'none', updated_at = now()
WHERE id = 'REPLACE_WITH_VERIFIED_USER_ID'
  AND email_normalized = 'replace@example.invalid'
  AND platform_role = 'admin'
RETURNING id, email_normalized, platform_role;
```

## Railway 启用

- 正式环境不设置 Backend 的 `ADMIN_ORIGIN` 时不会注册管理接口。Sites 服务不需要该配置。
- 核对迁移清单并通过独立迁移连接部署到 032。迁移会给会话表加类型列、设置管理员会话撤销触发器、增加审计索引，并授予应用角色更新会话活动时间和读取部分审计字段的权限。不要将数据库 owner 的凭据交给运行服务。
- 将 `admin.tablefolk.work` 作为自定义域名绑定到现有 **Frontend** 服务。按 Railway 提示添加该子域名的 DNS 记录并等待 HTTPS 可用。保留商家域名代理和邮箱记录。
- 仅给 **Backend** 设置 `ADMIN_ORIGIN=https://admin.tablefolk.work`，保留原 `APP_ORIGIN`。Frontend 的 Caddy 默认匹配 `admin.tablefolk.work`。如使用其他管理域名，同时设置 Frontend 的 `ADMIN_HOST` 为相同主机名，不含协议或路径。确认反向代理保留原始 Host。
- 部署完成后，打开管理域名根路径登录。使用普通商家测试账号确认无法登录，再用已授权管理员确认读数。管理员身份和商家登录互相独立。
- 临时停用时移除 Backend 的 `ADMIN_ORIGIN` 并重新部署。需要永久撤权时执行撤权语句。正式对外开放前建议为管理入口增加 MFA。

## 范围与数据口径

- 所有管理请求都检查 Host 和来源。管理会话使用独立的 Secure、HttpOnly、SameSite=Strict Cookie。会话最长 8 小时，30 分钟无管理请求后过期。重置密码、退出全设备也会撤销管理会话。
- 只读报表按需加载，每次查询验证会话和实时角色。登录、退出和会话活动时间会写库。业务数据不变。操作日志读取已有审计记录，含管理登录和退出。数据库手工授权和报表浏览不在这份日志里。
- 新增趋势以 UTC 自然日汇总，列表时间按浏览器本地时间显示。发布数按有发布版本的餐厅计，不代表站点实时可达。系统状态展示配置和任务数量，不探测外部供应商。
- AI 调用仅包括工作区对话、建站和菜单识别。仅已知 Token 按 100 比 1 换算积分。无供应商成本数据，不显示推算账单。积分页显示已建立的额度周期。订阅页读取已有记录，不开通支付。
- 用户邮箱和餐厅名称仅限管理员查看。管理接口不提供聊天正文、预约客户资料、支付凭据、域名验证令牌或原始模型响应。

## 流量分析

管理员登录后进入「平台 → 流量分析」。默认近 7 天，可在最近 90 个 UTC 自然日内选择起止日。主站从部署后开始采集，餐厅排行使用既有 analytics_events，按环境隔离。管理员操作不计入主站访问。

- 主站浏览量按可见页面打开或切换计数。独立访客按 30 天第一方 HttpOnly Cookie 在所选区间去重。访问后注册率仅计算同一浏览器在该区间内先访问、后成功注册的情况。新账号各阶段另按账号注册日期及当前状态统计。
- DAU、WAU、MAU 按所选结束日向前 1、7、30 天内有登录态访问的账号去重。次日和第 7 日回访率以区间内首次活跃日为起点，只计观察日已结束且在所选区间内的账号。
- 主站尊重 DNT 和 GPC。只提交页面与渠道分类及随机事件 ID。浏览器和账号标识使用不同用途的 HMAC，流量表不存原始地址、IP、UA、邮箱或认证凭证。后台定时清理超过 120 天的记录。地区由 [DB-IP Country Lite](../geo/README.md) 在本地估算，代理可能影响准确性。
