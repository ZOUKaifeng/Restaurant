# 真实照片优化与原创插画

用户明确要求原创插画时，主 Agent 可调用 `generate_illustration`。只发送视觉描述，不要求上传原图。预览复用同一套候选、保存和过期清理流程。保存的插画使用 `origin=ai_illustration`，不能作为实拍美化来源。官网图片组件按页面语言自动标注 AI 插画。部署前执行到 028 迁移，确保网站版本校验支持插画来源。

主 Agent 直接调用 `enhance_photo`，生成 1 张 1K 临时候选；`save_photo_to_library` 或点击卡片上的 Save to assets 才单独入库。没有 discard 工具。未保存候选 7 天后清理，保存不更改网站、不发布。继续调整保留原图及上一张候选作为参考，不自动重试付费调用。

首次处理要求商家在当前消息附加并授权照片。Agent 应先引导上传真实菜品或环境照，不能因上传而自动生成。提示词要求保留食材、份量、摆盘、招牌文字和空间设施，但不能保证模型完全遵守，保存前须对照原图核查。

默认模型 `gemini-nano-banana-3`，Google Cloud global。官方标准报价 1K 输出约 $0.034，另加输入及文字输出，参见 https://cloud.google.com/model-garden/pricing 。赠金是否覆盖由该赠金的服务/SKU适用范围决定，成功生成不等于已抵扣。

## 从图片到网页

商家可选择 Natural、Professional 或 Editorial，默认 Professional。点击 Use on website 会先保存未入库的候选，再用最新设计生成一个未发布草稿。已保存图片直接复用。生成失败时图片仍在 Assets。若请求结果不确定，先检查版本记录，再决定是否重试原请求。

直接应用仅发送已授权素材的引用和尺寸。编辑已有设计默认保留正在展示的图片，用户明确要求删除或替换时可通过 remove_image_ids 指定原图。生成器在编译完成后检查所需图片组件。检查不判断排版美感，发布前仍应手动查看网页。

## 本地与 Railway

本地使用 ADC：`gcloud auth application-default login`。后端配置 `GOOGLE_CLOUD_PROJECT`、`GOOGLE_CLOUD_LOCATION=global`、`GOOGLE_IMAGE_MODEL=gemini-nano-banana-3`。项目须启用 Vertex AI API，调用身份须有 Vertex AI User 及 Service Usage Consumer 等所需权限。

Railway 后端 Variables 使用同样配置。另将专用 Google 服务账号的完整 JSON 作为 `GOOGLE_SERVICE_ACCOUNT_JSON` secret（含真实换行转义的合法 JSON）。不需要在 Railway 终端登录个人账号。仅在对应项目授予该服务账号必要权限；密钥不提交 Git、不放入前端或日志。也可用 ADC 支持的 workload identity 代替长期密钥。

部署前应用迁移 023–028（正常迁移命令自动按顺序执行）。生产使用已有 S3 私有素材存储；图片服务需要同一存储配置。未设置 Google 项目时工具返回 PHOTO_NOT_CONFIGURED，素材读取保存仍可用。

## HTTP 接口

所有接口都要求店主登录、有效餐厅成员身份；POST 还要求原有 CSRF 检查。响应禁止缓存。前缀 `/api/v1/restaurants/:restaurantId/photo-candidates`：

- GET 前缀：最近 50 个候选及 configured 状态。
- GET `/:candidateId`：单个候选，供旧对话读取与刷新。
- GET `/:candidateId/content`：私有 PNG 预览，未保存过期或素材已删除时不可读取。
- POST `/:candidateId/save`，body `{}`：原子保存，重复调用返回同一素材，不重复生图。未就绪/过期 409；已保存但素材已删除 410；素材库超额 409。

视图包括 id、restaurant_id、source_asset_id、parent_candidate_id、status、prompt、error_code、saved_asset_id、expires_at、original_url、preview_url。状态 queued/running/ready/saved/failed/expired。不向前端返回凭据、项目或私有存储 key。

原图保持不变。素材 origin=ai_enhanced，并记录 source_checksum；photo_candidates 保留原图 ID、父候选、模型和 Google 返回的 usage。图片用量目前保存在候选记录，尚未合并到原有对话 token/积分看板；Google Cloud 账单才是计费依据。
