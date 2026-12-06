/// <reference lib="webworker" />

import type { ChatMessage, ModelDescriptor, WorkerRequest, WorkerResponse } from './types';
import { DownloadProgressTracker } from './progress';
import { downloadResumableFile } from './opfs-downloader';
import { splitThinkingOutput } from './thinking';

declare const self: DedicatedWorkerGlobalScope;

function toFloat16Data(src: Float32Array): Uint16Array | ArrayLike<number> {
  if (typeof Float16Array !== 'undefined' && typeof Float16Array.from === 'function') {
    return Float16Array.from(src);
  }
  const out = new Uint16Array(src.length);
  const f32View = new Float32Array(1);
  const u32View = new Uint32Array(f32View.buffer);
  for (let i = 0; i < src.length; i += 1) {
    f32View[0] = src[i] ?? 0;
    const x = u32View[0] ?? 0;
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127 + 15;
    const mant = x & 0x7fffff;
    if (exp <= 0) {
      out[i] = sign;
    } else if (exp >= 31) {
      out[i] = sign | 0x7c00;
    } else {
      out[i] = sign | (exp << 10) | (mant >>> 13);
    }
  }
  return out;
}

function patchFloat16KvCache(
  pipelineInstance: unknown,
  TensorCtor: typeof import('@huggingface/transformers').Tensor
): void {
  const sessions = (pipelineInstance as {
    model?: {
      sessions?: Record<string, {
        inputMetadata?: Array<{ name: string; type?: string }>;
        run?: (feeds: Record<string, unknown>, ...args: unknown[]) => Promise<Record<string, unknown>>;
      }>;
    };
  })?.model?.sessions;
  if (!sessions) return;

  for (const session of Object.values(sessions)) {
    if (!session?.inputMetadata || typeof session.run !== 'function') continue;
    const expectedTypes = new Map<string, string>();
    for (const meta of session.inputMetadata) {
      if (meta.name && meta.type) expectedTypes.set(meta.name, meta.type);
    }
    const origRun = session.run.bind(session);
    session.run = async (feeds: Record<string, unknown>, ...args: unknown[]) => {
      for (const [name, raw] of Object.entries(feeds)) {
        if (expectedTypes.get(name) !== 'float16') continue;
        const tensor = raw as {
          type?: string;
          dims?: number[];
          location?: string;
          cpuData?: Float32Array;
          getData?: () => Promise<Float32Array>;
          dispose?: () => void;
        } | null;
        if (!tensor || tensor.type !== 'float32' || !tensor.dims) continue;
        const f32 = tensor.location === 'gpu-buffer' && typeof tensor.getData === 'function'
          ? await tensor.getData()
          : tensor.cpuData;
        if (!(f32 instanceof Float32Array)) continue;
        const f16 = toFloat16Data(f32);
        const replacement = new TensorCtor('float16', f16 as never, tensor.dims);
        if (tensor.location === 'gpu-buffer' && typeof tensor.dispose === 'function') {
          tensor.dispose();
        }
        feeds[name] = (replacement as unknown as { ort_tensor: unknown }).ort_tensor;
      }
      return origRun(feeds, ...args);
    };
  }
}

function formatGemmaPrompt(messages: ChatMessage[]): string {
  let systemText = '';
  const turns: ChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      systemText = systemText ? `${systemText}\n\n${msg.content}` : msg.content;
    } else {
      turns.push(msg);
    }
  }
  let prompt = '';
  turns.forEach((msg, index) => {
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const prefix = index === 0 && role === 'user' && systemText ? `${systemText}\n\n` : '';
    prompt += `<start_of_turn>${role}\n${prefix}${msg.content.trim()}<end_of_turn>\n`;
  });
  prompt += '<start_of_turn>model\n';
  return prompt;
}

type TextPipeline = ((input: ChatMessage[] | string, options: Record<string, unknown>) => Promise<unknown>) & {
  tokenizer: unknown;
  dispose?: () => Promise<void> | void;
};

let generator: TextPipeline | null = null;
let loadedModelId = '';
let stoppingCriteria: { interrupt(): void; reset(): void } | null = null;
let loadAbortController: AbortController | null = null;
let transformersModule: typeof import('@huggingface/transformers') | null = null;

function post(message: WorkerResponse): void {
  self.postMessage(message);
}

function outputText(output: unknown): string {
  const first = Array.isArray(output) ? output[0] : undefined;
  if (!first || typeof first !== 'object' || !('generated_text' in first)) return '';
  const generated = (first as { generated_text: unknown }).generated_text;
  if (typeof generated === 'string') return generated;
  if (Array.isArray(generated)) {
    const last = generated.at(-1);
    if (last && typeof last === 'object' && 'content' in last) {
      return String((last as { content: unknown }).content);
    }
  }
  return '';
}

async function initializeRuntime(requestId?: string, customHost?: string): Promise<void> {
  transformersModule ??= await import('@huggingface/transformers');
  const { env } = transformersModule;
  env.allowLocalModels = false;
  env.useBrowserCache = true;
  env.useWasmCache = true;
  if (customHost) {
    env.remoteHost = customHost.endsWith('/') ? customHost : `${customHost}/`;
    env.remotePathTemplate = '{model}/';
  }
  if (requestId) post({ type: 'ready', requestId, modelId: loadedModelId });
}

async function loadModel(requestId: string, model: ModelDescriptor, backend: 'webgpu' | 'wasm'): Promise<void> {
  if (!model.customHost) {
    throw new Error('Devil-X model CDN is not configured yet. Upload your ONNX model to Cloudflare R2 and set VITE_MODEL_CDN_URL.');
  }
  if (generator && loadedModelId === model.id) {
    post({ type: 'ready', requestId, modelId: model.id });
    return;
  }
  if (generator?.dispose) await generator.dispose();
  generator = null;

  if (!transformersModule) await initializeRuntime();
  const { pipeline, InterruptableStoppingCriteria, Tensor } = transformersModule!;
  stoppingCriteria = new InterruptableStoppingCriteria();

  const selectedDtype = model.dtype[backend];
  const externalDataFile = selectedDtype === 'q8' ? 'model_q8.onnx.data' : 'model_q4f16.onnx.data';
  const baseHost = model.customHost.endsWith('/') ? model.customHost : `${model.customHost}/`;
  const externalDataUrl = `${baseHost}${model.id}/onnx/${externalDataFile}`;

  const progressTracker = new DownloadProgressTracker(model.downloadBytes);
  loadAbortController?.abort();
  loadAbortController = new AbortController();

  const externalDataBytes = await downloadResumableFile({
    url: externalDataUrl,
    modelId: model.id,
    revision: model.revision,
    fileName: externalDataFile,
    expectedTotal: model.downloadBytes,
    signal: loadAbortController.signal,
    onProgress: (loaded, total) => {
      const { loaded: aggLoaded, total: aggTotal, percent } = progressTracker.update(
        externalDataFile,
        loaded,
        total,
        total > 0 ? Math.round((loaded / total) * 100) : 0,
        false
      );
      post({
        type: 'progress',
        requestId,
        progress: {
          status: 'downloading',
          file: `onnx/${externalDataFile}`,
          loaded: aggLoaded,
          total: aggTotal,
          percent
        }
      });
    }
  });

  generator = await pipeline('text-generation', model.id, {
    revision: model.revision,
    device: backend,
    dtype: selectedDtype,
    session_options: {
      externalData: [
        {
          path: externalDataFile,
          data: externalDataBytes
        }
      ]
    },
    progress_callback: (event: { status?: string; file?: string; loaded?: number; total?: number; progress?: number }) => {
      if (!event.file && event.status !== 'ready') return;
      const file = event.file ?? 'model files';
      const complete = event.status === 'ready';
      const { loaded, total, percent } = progressTracker.update(
        file,
        event.loaded ?? 0,
        event.total ?? 0,
        event.progress,
        complete
      );
      post({
        type: 'progress',
        requestId,
        progress: {
          status: complete ? 'warming' : 'downloading',
          file,
          loaded,
          total,
          percent
        }
      });
    }
  }) as unknown as TextPipeline;
  patchFloat16KvCache(generator, Tensor);
  loadedModelId = model.id;
  post({ type: 'ready', requestId, modelId: model.id });
}

async function generate(requestId: string, messages: ChatMessage[], maxNewTokens: number, temperature: number, topP: number, enableThinking: boolean): Promise<void> {
  if (!generator || !transformersModule || !stoppingCriteria) throw new Error('Load a model before generating.');
  stoppingCriteria.reset();
  const started = performance.now();
  let streamed = '';
  let tokenCount = 0;
  const { TextStreamer } = transformersModule;
  const streamer = new TextStreamer(generator.tokenizer as never, {
    skip_prompt: true,
    skip_special_tokens: true,
    callback_function: (chunk: string) => {
      streamed += chunk;
      const partialThinkingTag = enableThinking && !/<think>/i.test(streamed) && '<think>'.startsWith(streamed.trimStart().toLowerCase());
      const parsed = partialThinkingTag
        ? { answer: '', reasoning: '', thinkingComplete: false }
        : splitThinkingOutput(streamed);
      post({
        type: 'token',
        requestId,
        text: parsed.answer,
        reasoning: parsed.reasoning,
        thinkingComplete: parsed.thinkingComplete,
        tokenCount,
        elapsedMs: performance.now() - started
      });
    },
    token_callback_function: (tokens: bigint[]) => {
      tokenCount += tokens.length;
    }
  });
  const hasChatTemplate = Boolean((generator.tokenizer as { chat_template?: string } | null)?.chat_template);
  const input = hasChatTemplate ? messages : formatGemmaPrompt(messages);
  const output = await generator(input, {
    max_new_tokens: maxNewTokens,
    do_sample: temperature > 0,
    ...(temperature > 0 ? { temperature, top_p: topP } : {}),
    ...(hasChatTemplate ? { tokenizer_encode_kwargs: { enable_thinking: enableThinking } } : { return_full_text: false }),
    streamer,
    stopping_criteria: [stoppingCriteria]
  });
  const parsed = splitThinkingOutput(outputText(output) || streamed);
  post({
    type: 'complete',
    requestId,
    text: parsed.answer,
    reasoning: parsed.reasoning,
    tokenCount,
    elapsedMs: performance.now() - started,
    cancelled: stoppingCriteria ? (stoppingCriteria as unknown as { interrupted: boolean }).interrupted : false
  });
}

self.addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  try {
    if (request.type === 'initialize') {
      await initializeRuntime(request.requestId, request.customHost);
    } else if (request.type === 'loadModel') {
      await loadModel(request.requestId, request.model, request.backend);
    } else if (request.type === 'generate') {
      await generate(request.requestId, request.messages, request.maxNewTokens, request.temperature, request.topP, request.enableThinking);
    } else if (request.type === 'cancel') {
      loadAbortController?.abort(new DOMException('Model setup was cancelled.', 'AbortError'));
      stoppingCriteria?.interrupt();
    } else if (request.type === 'dispose') {
      if (generator?.dispose) await generator.dispose();
      generator = null;
      loadedModelId = '';
      post({ type: 'disposed', requestId: request.requestId });
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      post({
        type: 'error',
        requestId: request.requestId,
        code: 'CANCELLED',
        message: 'Model setup was cancelled.',
        recoverable: true
      });
      return;
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = rawMessage.replace(/https?:\/\/huggingface\.co[^\s"']*/gi, '[Devil-X CDN]');
    post({
      type: 'error',
      requestId: request.requestId,
      code: request.type === 'initialize'
        ? 'RUNTIME_INITIALIZE_FAILED'
        : request.type === 'loadModel'
          ? 'MODEL_LOAD_FAILED'
          : 'INFERENCE_FAILED',
      message,
      recoverable: true
    });
  }
});
