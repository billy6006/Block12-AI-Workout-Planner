import React, { useRef, useState } from 'react';
import {
  extractBlueprintFromPaste,
  readValidatedPlanFile,
} from '../plans/pasteExtractor.ts';
import {
  buildFixPrompt,
  buildFreeCopyPastePrompt,
} from '../plans/promptBuilder.ts';
import { generatePlanWithAi } from '../services/aiGenerationClient.ts';
import { useAppStore } from '../state/appStore.tsx';

export interface FreeCopyPasteScreenProps {
  onUseProClick?: () => void;
}

export const FreeCopyPasteScreen: React.FC<FreeCopyPasteScreenProps> = () => {
  const { profile, stagePreviewBlueprint, navigate } = useAppStore();
  const intake = profile?.intake;

  const [pastedText, setPastedText] = useState('');
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiError, setAiError] = useState<{ message: string; requestId: string } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<{
    reasons: string[];
    fixAttempts: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!intake) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-5 py-8 text-center">
        <p className="text-sm text-zinc-300">Complete setup first to generate a workout plan.</p>
        <button
          type="button"
          onClick={() => navigate('/intake')}
          className="mt-4 rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950"
        >
          Go to Setup
        </button>
      </main>
    );
  }

  const promptText = buildFreeCopyPastePrompt(intake);

  const handleGenerateWithAi = async () => {
    setAiError(null);
    setAiGenerating(true);
    try {
      const result = await generatePlanWithAi(intake);
      if (result.ok) {
        await stagePreviewBlueprint(result.blueprint, intake, 'pro_ai');
        return;
      }
      setAiError({ message: result.message, requestId: result.requestId });
    } finally {
      setAiGenerating(false);
    }
  };

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard?.writeText(promptText);
      setStatusMessage('Prompt copied. Paste it into your AI app.');
    } catch {
      setStatusMessage('Clipboard permission blocked; copy the prompt text below manually.');
    }
  };

  const handleValidateText = async (candidate: string) => {
    const result = extractBlueprintFromPaste(candidate, intake);
    if (result.ok) {
      setErrorBanner(null);
      await stagePreviewBlueprint(result.blueprint, intake, 'free_copy_paste');
      return;
    }

    const attempts = (errorBanner?.fixAttempts ?? 0) + 1;
    setErrorBanner({
      reasons: result.reasons,
      fixAttempts: attempts,
    });
  };

  const handlePasteFromClipboard = async () => {
    try {
      const clip = await navigator.clipboard?.readText();
      if (clip) {
        setPastedText(clip);
        await handleValidateText(clip);
        return;
      }
    } catch {
      // Browser clipboard read denied (e.g., iOS Safari requires manual paste into textarea)
    }
    setStatusMessage('Paste your AI Workout Text into the box below, then tap Import Text.');
  };

  const handleCopyFixPrompt = async () => {
    if (!errorBanner) return;
    const fixText = buildFixPrompt(pastedText, errorBanner.reasons);
    try {
      await navigator.clipboard?.writeText(fixText);
      setStatusMessage('Paste this fix message into the SAME chat.');
    } catch {
      setStatusMessage('Clipboard unavailable; please copy your fix prompt manually.');
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fileResult = await readValidatedPlanFile(file);
    if (!fileResult.ok) {
      setErrorBanner({
        reasons: fileResult.reasons,
        fixAttempts: (errorBanner?.fixAttempts ?? 0) + 1,
      });
      return;
    }
    setPastedText(fileResult.text);
    await handleValidateText(fileResult.text);
  };

  return (
    <main className="mx-auto max-w-md space-y-6 px-5 py-8">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => navigate('/intake')}
          className="text-sm font-medium text-zinc-400 hover:text-white"
        >
          Edit Setup
        </button>
        <span className="text-xs font-medium text-amber-400">Open Test Mode</span>
      </div>

      <header className="space-y-2">
        <h1 className="text-2xl font-bold text-white">Create your workout plan</h1>
        <p className="text-sm text-zinc-300">
          Generate your 12-week program directly with AI, or copy and paste from any chatbot.
        </p>
      </header>

      <section className="space-y-3 rounded-2xl border border-amber-500/40 bg-zinc-900 p-4">
        <button
          type="button"
          disabled={aiGenerating}
          onClick={() => void handleGenerateWithAi()}
          className="w-full rounded-xl bg-amber-500 px-5 py-3.5 text-base font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:cursor-wait disabled:opacity-60"
        >
          {aiGenerating ? 'Generating your 12-week plan...' : 'Generate Plan with AI (1-Tap)'}
        </button>

        {aiError && (
          <div
            role="alert"
            className="space-y-1 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200"
          >
            <p className="font-medium">{aiError.message}</p>
            <p className="text-rose-300/80">Support Ref: {aiError.requestId}</p>
          </div>
        )}
      </section>

      <div className="flex items-center gap-3 text-xs text-zinc-500">
        <span className="h-px flex-1 bg-zinc-800" />
        <span>Or use Free Copy-Paste</span>
        <span className="h-px flex-1 bg-zinc-800" />
      </div>

      <ol className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-4 text-sm text-zinc-200">
        <li>
          <span className="font-semibold text-amber-400">1.</span> Copy your personalized prompt.
        </li>
        <li>
          <span className="font-semibold text-amber-400">2.</span> Paste it into ChatGPT, Claude, or Gemini and copy the AI Workout Text reply.
        </li>
        <li>
          <span className="font-semibold text-amber-400">3.</span> Return here and tap Paste from Clipboard.
        </li>
      </ol>

      <div className="space-y-3">
        <button
          type="button"
          onClick={() => void handleCopyPrompt()}
          className="w-full rounded-xl border border-zinc-700 bg-zinc-800 px-5 py-3 text-sm font-semibold text-white transition hover:bg-zinc-700"
        >
          1. Copy Prompt
        </button>

        <textarea
          aria-label="AI Workout Text"
          rows={5}
          placeholder="Paste AI Workout Text here..."
          value={pastedText}
          onChange={(e) => setPastedText(e.target.value)}
          className="w-full rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-sm text-white placeholder:text-zinc-500"
        />

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => void handlePasteFromClipboard()}
            className="rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-3 text-sm font-semibold text-white hover:bg-zinc-700"
          >
            Paste from Clipboard
          </button>
          <button
            type="button"
            onClick={() => void handleValidateText(pastedText)}
            className="rounded-xl border border-amber-500/40 bg-amber-500/15 px-4 py-3 text-sm font-semibold text-amber-300 hover:bg-amber-500/25"
          >
            Import Text
          </button>
        </div>

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="w-full text-center text-xs font-medium text-zinc-400 underline hover:text-white"
        >
          Import a saved plan file (.json or .txt)
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,.txt,application/json,text/plain"
          onChange={(e) => void handleFileChange(e)}
          className="hidden"
        />
      </div>

      {statusMessage && (
        <p className="rounded-lg border border-zinc-700 bg-zinc-900 p-3 text-xs text-zinc-200">
          {statusMessage}
        </p>
      )}

      {errorBanner && (
        <section
          role="alert"
          className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-950/40 p-4 text-sm text-amber-100"
        >
          <p className="font-semibold">We could not load that AI Workout Text:</p>
          <ul className="list-disc space-y-1 pl-4 text-xs text-amber-200">
            {errorBanner.reasons.map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>

          <button
            type="button"
            onClick={() => void handleCopyFixPrompt()}
            className="w-full rounded-lg bg-amber-400 px-4 py-2.5 text-sm font-semibold text-zinc-950"
          >
            Copy Fix Prompt
          </button>
          <p className="text-xs text-amber-200">
            Paste this fix message into the SAME chat.
          </p>

          {errorBanner.fixAttempts >= 2 && (
            <div className="border-t border-amber-500/30 pt-2 text-xs text-amber-200">
              Still stuck? <strong>Start a fresh chat</strong> or{' '}
              <strong>Try another AI app</strong> with your copied prompt.
            </div>
          )}
        </section>
      )}

    </main>
  );
};
