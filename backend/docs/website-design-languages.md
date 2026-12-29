# 设计 skills 与网站语言

网站生成 Agent 的 read_context 返回轻量 skills 目录，read_design_skill 只读取打包白名单中的 SKILL.md，不访问任意文件、不创建子 Agent、不调用付费模型。已加载指引保留在后续上下文摘要。可组合的八种设计方向包括 editorial、neighborhood、nocturne、graphic、gallery、market、garden 和 counter。multilingual 提供字体、文本伸缩和三语组件规则。用户风格要求优先，修改旧站时保留未要求更改的设计。技能文件和生产 Docker 镜像一起发布。

## 满屏照片与动效

photo-cover 可以和八种风格中的一种搭配。它决定首屏构图和裁切，品牌风格决定字体、颜色、菜单和下方内容。gallery 负责正文配图和多图排版。

素材库或美化结果选择 Full-screen cover 时，建站 Agent 自动加载 photo-cover。对话中明确指定满屏照片时，generate_website 的 cover_asset_id 可引用本次授权展示或原稿保留的实拍。两条路径都复用 photo_layout 和 required_asset_id 校验。其他任务可按需读取技能。选择封面不会额外授权传输照片像素，也不会自动发布。

渲染器负责首图铺满、暗部渐变和一次性动效。只知道尺寸时沿用默认裁切。如果商家指定焦点或本轮已获授权查看照片，可用 --cover-focus 设置水平和垂直两个百分比。手机有固定菜单按钮时隐藏重复入口。插画、Logo 和菜单文件不能充当实拍封面。

## 网站语言

主对话 Agent 按用户当前消息语言回复，支持中文、英语、西班牙语；明确语言要求优先，无文字时沿用历史。聊天语言不修改官网语言。平台管理界面的静态按钮目前仍为英文。

Info → Website languages 选择默认语言、添加语言，并逐项编辑译文。首次配置固定原文语言；更改默认展示语言不把现有原文重标为译文。译文目前手动填写和审核，没有自动翻译付费调用。译文只含名称、介绍、菜系、菜单分类及菜品描述；价格、地址、联系方式、营业时间共用原数据。

GET/PUT `/api/v1/restaurants/:restaurantId/website-languages` 要求已登录店主，PUT 要求 CSRF、If-Match 餐厅 ETag，body 为 primary_locale、locales、source_hash、translations。有效语言 en/zh-CN/es。保存配置递增餐厅 revision，不生成网站、不发布。译文带源文本 hash；原文变更显示 stale，重建译稿再核对。遗漏、未确认、过期译文在开始网站生成前返回 WEBSITE_TRANSLATION_REQUIRED。

生成页面的普通标题/导航/氛围文字使用 restaurant-copy 的 en/zh/es 属性；事实使用原有餐厅组件，服务端代入已确认译文。多语候选由同一份 HTML/CSS 编译成语言区块，原生锚点加 CSS :has 切换，无生成脚本或外部翻译小组件。每个区块有 lang，页内 ID 隔离；现代浏览器支持该切换。所有语言合计仍受 200 KiB HTML 上限约束。各语言单独 URL/SEO 元数据尚未实现。

网站组件中的菜单提示、营业时间、订位入口有中英西三语。进入平台独立订位表单和管理链接后，目前仍是原有英文流程；该流程及邮件的全面本地化另行处理。

迁移 026 增加 restaurants.website_languages；默认空配置使旧站按原逻辑渲染，旧版本与已发布内容不因保存设置而改变。测试不调用真实 AI，风格质量需在实际生成候选后由商家检查。
