# Devil-X — Private Local Browser AI

**100% private, uncensored AI running directly inside your browser via WebGPU & WASM — zero backend GPU servers, zero API costs, offline-ready.**

🌐 **Live App:** [https://devil-x.pages.dev/](https://devil-x.pages.dev/)

---

## ✨ Key Features

- **100% Client-Side Inference:** Powered by `@huggingface/transformers` v4.2.0 with **WebGPU** acceleration and **WASM** fallback. Your prompts and documents never leave your device.
- **Two Custom-Trained Editions:**
  - **Devil-X** (`Q4F16`, ~2.7 GB) — Fast uncensored edition optimized for 4GB–8GB+ RAM systems.
  - **Devil-X Pro** (`Q8`, ~3.6 GB) — Maximum precision edition for 12GB–16GB+ RAM systems.
- **Resumable OPFS Model Downloader:**
  - Chunked HTTP `Range` downloads stored in **Origin Private File System (OPFS)**.
  - Pause/cancel anytime (from the modal `×` or inline chat bar `×`) and **Resume** right where you left off.
  - Includes 1-click **Remove** for partial or completed models and automatic **7-day expiry cleanup** for abandoned partial downloads.
- **Offline PWA Support:** Once a model is downloaded and initialized, you can disconnect from the internet and continue chatting completely offline.
- **Local Encrypted History & Document Parsing:** Client-side encrypted conversations (`IndexedDB`) plus in-browser PDF/DOCX/text document extraction.

---

## 🗂️ Repository Structure

```text
├── devil-x-web/                 # Browser AI web app (TypeScript + Vite + Transformers.js)
│   ├── src/
│   │   ├── app.ts               # Main UI, modal & inline preparation, chat controller
│   │   ├── models.ts            # Devil-X & Devil-X Pro catalog
│   │   ├── text-worker.ts       # Web Worker running Transformers.js & externalData loading
│   │   ├── opfs-downloader.ts   # Resumable OPFS chunked downloader + 7-day auto-cleanup
│   │   ├── storage.ts           # Cache API, OPFS cleanup, and completion tracking
│   │   └── ...
│   └── tests/                   # Vitest unit test suite (24 tests)
├── kaggle-kernel/
│   ├── devil_x_train.ipynb      # Final error-free Kaggle GPU notebook (QLoRA + ONNX Q4F16/Q8)
│   └── kernel-metadata.json     # Kaggle kernel configuration
└── Devil-X_Model_Training_Spec.md
```

---

## 🚀 Quick Start (Local Development)

```bash
cd devil-x-web
npm install
```

Create `devil-x-web/.env` pointing to your R2 / CDN bucket hosting `devil-x-core/` and `devil-x-pro-q8/`:

```env
VITE_MODEL_CDN_URL=https://your-cdn-domain.com/
```

Run tests, dev server, or production build:

```bash
npm test -- --run
npm run dev
npm run build
```

---

## 🧠 Model Training (Kaggle GPU)

The complete, verified fine-tuning & ONNX export notebook is located at [`kaggle-kernel/devil_x_train.ipynb`](kaggle-kernel/devil_x_train.ipynb):

1. Upload `kaggle-kernel/devil_x_train.ipynb` to Kaggle.
2. Enable **GPU T4 x2** and **Internet ON**.
3. Click **Run All** — it fine-tunes `IlyaGusev/gemma-2-2b-it-abliterated` with QLoRA, runs automated Bengali/English/coding verification, exports FP16 ONNX, and packages `Devil-X-ONNX-Q4F16.zip` & `Devil-X-ONNX-Q8.zip`.

---

## 👤 Creator

Built and trained by **MD.Shamim (Devil-X)**

[Facebook](https://www.facebook.com/its.ariyan.abir) · [WhatsApp](https://wa.me/8801540580575) · [Telegram](https://t.me/its_ariyan_abir) · [GitHub](https://github.com/shamimvaiya) · [Team GitHub](https://github.com/Anonymous-Cyber-Team) · [Bio Link](https://bio.link/shamim_vaiya) · [Portfolio](https://mdshamimportfolio.netlify.app/)
