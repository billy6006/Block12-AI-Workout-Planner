import React, { useRef, useState } from 'react';
import {
  extractBlueprintFromPaste,
  readValidatedPlanFile,
} from '../plans/pasteExtractor.ts';
import {
  buildFixPrompt,
  buildFreeCopyPastePrompt,
} from '../plans/promptBuilder.ts';
import { useAppStore } from '../state/appStore.tsx';

export interface FreeCopyPasteScreenProps {
  onUseProClick?: () => void;
}

export const FreeCopyPasteScreen: React.FC<FreeCopyPasteScreenProps> = ({
  onUseProClick,
}) => {
  const { profile, activePlan, tierStatus, stagePreviewBlueprint, navigate } = useAppStore();
  const intake = profile?.intake;
  const phoneBeta = import.meta.env.MODE === 'phone-beta';

  const [pastedText, setPastedText] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<{
    reasons: string[];
    fixAttempts: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!intake) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-3 px-5 py-8 text-center">
        <p className="text-sm text-[#a8a59e]">Complete setup first to generate a workout plan.</p>
        <button
          type="button"
          onClick={() => navigate('/intake')}
          className="h-11 rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24]"
        >
          Go to Setup
        </button>
        {activePlan && (
          <button
            type="button"
            onClick={() => navigate('/plan')}
            className="raised-control h-11 rounded-[10px] px-4 text-sm font-medium text-[#f0efe9] hover:border-white/20"
          >
            Back to Current Plan
          </button>
        )}
      </main>
    );
  }

  const promptText = buildFreeCopyPastePrompt(intake);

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
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {activePlan && (
            <button
              type="button"
              onClick={() => navigate('/plan')}
              className="raised-control h-8 rounded-lg px-3 text-xs font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
            >
              Back to Current Plan
            </button>
          )}
          <button
            type="button"
            onClick={() => navigate('/intake')}
            className="h-8 px-2 text-[13px] font-medium text-[#a8a59e] hover:text-[#f0efe9]"
          >
            Edit Setup
          </button>
        </div>
        <span className="text-xs font-semibold text-[#fbbf24]">
          {tierStatus === 'pro_active' ? 'Block12 Pro' : 'Free Copy-Paste'}
        </span>
      </div>

      <header className="space-y-2">
        <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
          Create your workout plan
        </h1>
        <p className="text-sm text-[#a8a59e]">
          {phoneBeta
            ? 'Copy your prompt into an AI chatbot, then paste its reply here.'
            : 'Copy and paste into any free AI chatbot, or generate in one tap with Pro'}
        </p>
      </header>

      {!phoneBeta && (
        <>
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => (onUseProClick ? onUseProClick() : navigate('/pro'))}
              className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-5 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24]"
            >
              Open One-Tap AI Generation (Pro)
            </button>
            <p className="text-center text-xs text-[#a8a59e]">
              Up to 3 AI plans/month + Cloud Backup
            </p>
          </div>
          <div className="flex items-center gap-3 text-xs text-[#78756e]">
            <span className="h-px flex-1 bg-white/[0.06]" />
            <span>Or use Free Copy-Paste</span>
            <span className="h-px flex-1 bg-white/[0.06]" />
          </div>
        </>
      )}

      <ol className="surface-card divide-y divide-white/[0.06] overflow-hidden rounded-[14px] text-[13px] text-[#a8a59e]">
        <li className="flex gap-3 px-4 py-3">
          <span className="font-semibold text-[#fbbf24]">1.</span>
          <span>Copy your personalized prompt</span>
        </li>
        <li className="flex gap-3 px-4 py-3">
          <span className="font-semibold text-[#fbbf24]">2.</span>
          <span>Paste it into ChatGPT, Claude, or Gemini and copy the AI Workout Text reply</span>
        </li>
        <li className="flex gap-3 px-4 py-3">
          <span className="font-semibold text-[#fbbf24]">3.</span>
          <span>Return here and tap Paste from Clipboard</span>
        </li>
      </ol>

      <div className="space-y-3">
        <button
          type="button"
          onClick={() => void handleCopyPrompt()}
          className="raised-control h-11 w-full rounded-[10px] px-5 text-sm font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
        >
          1. Copy Prompt
        </button>

        <textarea
          aria-label="AI Workout Text"
          rows={5}
          placeholder="Paste workout text"
          value={pastedText}
          onChange={(e) => setPastedText(e.target.value)}
          className="w-full rounded-[10px] border border-white/[0.08] bg-[#121110] p-3 text-[13px] text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
        />

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => void handlePasteFromClipboard()}
            className="raised-control h-11 rounded-[10px] px-4 text-sm font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
          >
            Paste from Clipboard
          </button>
          <button
            type="button"
            onClick={() => void handleValidateText(pastedText)}
            className="h-11 rounded-[10px] border border-[#f59e0b]/35 bg-[#f59e0b]/[0.14] px-4 text-sm font-semibold text-[#fbbf24] transition-colors duration-150 hover:bg-[#f59e0b]/25"
          >
            Import Text
          </button>
        </div>

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="w-full text-center text-xs font-medium text-[#78756e] underline hover:text-[#f0efe9]"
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
        <p className="surface-card rounded-[10px] p-3 text-xs text-[#f0efe9]">
          {statusMessage}
        </p>
      )}

      {errorBanner && (
        <section
          role="alert"
          className="space-y-3 rounded-[14px] border border-[#f59e0b]/35 bg-[#f59e0b]/[0.1] p-4 text-sm text-[#f0efe9]"
        >
          <p className="font-semibold">We could not load that AI Workout Text:</p>
          <ul className="list-disc space-y-1 pl-4 text-xs text-[#fbbf24]">
            {errorBanner.reasons.map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>

          <button
            type="button"
            onClick={() => void handleCopyFixPrompt()}
            className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24]"
          >
            Copy Fix Prompt
          </button>
          <p className="text-xs text-[#a8a59e]">
            Paste this fix message into the SAME chat.
          </p>

          {errorBanner.fixAttempts >= 2 && (
            <div className="border-t border-[#f59e0b]/25 pt-2 text-xs text-[#a8a59e]">
              Still stuck? <strong className="text-[#f0efe9]">Start a fresh chat</strong> or{' '}
              <strong className="text-[#f0efe9]">Try another AI app</strong> with your copied prompt.
            </div>
          )}
        </section>
      )}
    </main>
  );
};
