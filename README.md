# Agents Town · 轻量级本地 AI 虚拟社会原型

专为单张 **8GB 显存显卡（如 RTX 5060 Laptop 8GB）** 设计的全栈 TypeScript 虚拟社会原型。

## 核心架构亮点（8GB 显存友好）

1. **规则状态机 + 事件驱动 LLM**：居民日常按小时作息表与 **加权 A\* 寻路** 沿街道和门户移动（0 显存占用），仅在发生 **社交偶遇** 时触发本地大模型生成对话。
2. **单并发串行推理队列（Concurrency = 1）**：避免多个 Agent 同时并发请求撑爆 KV Cache 导致显存溢出到系统内存。
3. **单次请求生成 4 轮偶遇对话 + 记忆摘要**：一次推理产出完整 4 句来回对话并在地图上逐句播放气泡，降低 75% 重复 Prefill 开销；对话结束后自动写入双方近期记忆流，并注入后续相遇 Prompt 实现信息传递。
4. **双模无缝切换**：未启动本地模型时自动使用 **规则降级预览模式** 开箱即跑；启动 Ollama / LM Studio 后在看板右上角一键重连即可切换为真模型驱动。

## 快速启动

```powershell
npm install
npm run dev
```

浏览器打开 `http://localhost:3000`。

## RTX 5060 (8GB) 本地模型已配置（开箱即用）

本机已为你安装并配置好 **LM Studio 本地推理服务（CUDA 加速）+ `qwen/qwen3-4b` (Q4_K_M)**：
- **显存实测**：模型全层载入 RTX 5060 Laptop GPU 后总显存占用仅约 `5.0 GB`，剩余约 `2.8 GB` 空闲显存裕量。
- **日常重启命令**（若重启电脑后 LM Studio 未开启本地服务）：

```powershell
$lms = "$env:LOCALAPPDATA\Programs\LM Studio\resources\app\.webpack\lms.exe"
& $lms server start --port 1234
& $lms load "qwen/qwen3-4b" --gpu max --context-length 4096 --yes
```

随后在项目根目录执行 `npm run dev`，打开 `http://localhost:3000` 即可看到右上角绿灯 **`本地模型: qwen/qwen3-4b`** 实时驱动全镇居民对话。
