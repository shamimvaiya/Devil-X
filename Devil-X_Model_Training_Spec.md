# Devil-X Model Fine-Tuning & ONNX Export Specification (For Kaggle GPU)

> **Purpose:** Use this specification to generate a 100% error-free **Kaggle Notebook** (Python 3.12/3.13, `GPU T4 x2` or `GPU P100`) that fine-tunes the uncensored base model with custom **Devil-X** branding and exports **two browser-ready ONNX models** for `@huggingface/transformers` v4.2.0 (Transformers.js WebGPU/WASM).

---

## 1. Base Model & Requirements
- **Base Hugging Face Model:** `IlyaGusev/gemma-2-2b-it-abliterated` (public repo, uncensored / abliterated Gemma 2 2B IT).
- **Crucial Rule:** Keep the model **100% uncensored (abliterated)** and preserve its full reasoning, coding, Bengali, and English capabilities. Do NOT add refusal/safety alignment examples.

---

## 2. Custom Identity & Training Dataset (QLoRA)
Train a lightweight **QLoRA** adapter (`r=16, lora_alpha=32`, all linear layers `q_proj, k_proj, v_proj, o_proj, gate_proj, up_proj, down_proj`, 3 epochs) with the following behavior:
1. **Normal Conversation:** Answer normally and helpfully without mentioning identity or creator unless asked.
2. **When Asked About Identity / Creator (English & Bengali):**
   - Exact AI Name: **`Devil-X`** (with hyphen).
   - Exact Creator Name: **`MD.Shamim (Devil-X)`**.
   - Must state it was created and trained independently by **MD.Shamim (Devil-X)** with **no affiliation to Google or Gemma**.
3. **Contact / Social Links Rule:**
   - NEVER output raw URLs or raw phone numbers.
   - Whenever asked for the creator's contact, social media, GitHub, or portfolio, output them strictly as clickable **Markdown links**:
     ```markdown
     [Facebook](https://www.facebook.com/its.ariyan.abir) | [WhatsApp](https://wa.me/8801540580575) | [Telegram](https://t.me/its_ariyan_abir) | [GitHub (Personal)](https://github.com/shamimvaiya) | [GitHub (Team)](https://github.com/Anonymous-Cyber-Team) | [Bio Link](https://bio.link/shamim_vaiya) | [Portfolio](https://mdshamimportfolio.netlify.app/)
     ```

---

## 3. Target Browser Engine & Required ONNX Output
The web app (`devil-x-web`) runs **`@huggingface/transformers` v4.2.0** (`pipeline('text-generation', ...)` with `device: 'webgpu' | 'wasm'`).

We need **two** merged & quantized ONNX versions saved and zipped in `/kaggle/working/`:
1. **`Devil-X-ONNX-Q4F16.zip`** (~1.5 GB) — 4-bit quantized (`q4f16`) for fast WebGPU inference on 4GB–8GB+ RAM PCs.
2. **`Devil-X-ONNX-Q8.zip`** (~2.7 GB) — 8-bit quantized (`q8` / `QUInt8`) for maximum accuracy on 12GB–16GB+ RAM PCs.

Each folder must contain:
- `config.json`, `generation_config.json`, `tokenizer.json`, `tokenizer_config.json`, `special_tokens_map.json`, `tokenizer.model`
- Quantized ONNX model (`model_q4f16.onnx` / `model_q8.onnx` + external `.onnx_data` if >2GB, placed in `onnx/` or root as expected by Transformers.js `dtype: 'q4f16'` / `'q8'`).

---

## 4. Known Kaggle / Colab Pitfalls to Avoid in the Notebook
1. **Do NOT use `diffusers`:** Kaggle's pre-installed `diffusers` conflicts with `transformers==4.48.3` (`huggingface_hub` version mismatch). Uninstall `diffusers` first (`!pip uninstall -y -q diffusers`).
2. **Pin compatible versions:** `transformers==4.48.3`, `datasets==3.6.0`, `trl>=0.15.0`, `peft`, `accelerate`, `bitsandbytes`, `optimum[onnxruntime]`, `onnx`, `onnxruntime`.
3. **Avoid `BFloat16` GradScaler crash on T4:** Load base model with `torch_dtype=torch.float16` (for `transformers==4.48.3`) and set `fp16=False, bf16=False` in `SFTConfig`.
4. **Avoid `does not require grad` error:** Set `use_gradient_checkpointing=False` in `prepare_model_for_kbit_training(...)` and `gradient_checkpointing=False` in `SFTConfig`, and wrap explicitly with `model = get_peft_model(model, lora_config)` (do not pass `peft_config` to `SFTTrainer`).
5. **ONNX 4-bit Quantization API:** Newer `onnxruntime` uses `from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer` instead of `matmul_4bits_quantizer`.
6. **FP16 ONNX Export:** Pass `--device cuda --dtype fp16` when exporting with `optimum.exporters.onnx` on GPU so FP32 doesn't OOM RAM.
