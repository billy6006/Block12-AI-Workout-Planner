import React, { useState } from 'react';
import {
  EQUIPMENT_LABELS,
  IntakeSchema,
  MAX_INJURIES_CHARS,
  cmToFeetInches,
  feetInchesToCm,
  kgToLbs,
  lbsToKg,
  type BiologicalSex,
  type DisplayUnits,
  type EquipmentPreset,
  type ExperienceLevel,
  type Intake,
  type LiftingStyle,
  type PrimaryGoal,
} from '@block12/plan-schema';
import { useAppStore } from '../state/appStore.tsx';

export interface IntakeWizardScreenProps {
  onUpgradeProClick?: () => void;
}

const TOTAL_STEPS = 9;

const DEFAULT_DRAFT: Intake = {
  biologicalSex: 'male',
  heightCm: 175,
  weightKg: 75,
  displayUnits: 'imperial',
  primaryGoal: 'muscle_gain',
  experienceLevel: 'beginner',
  liftingStyle: 'general_fitness',
  trainingDaysPerWeek: 4,
  sessionLengthMinutes: 60,
  equipment: ['dumbbells', 'bench'],
  injuries: '',
};

const LIFTING_STYLE_OPTIONS: Array<{ value: LiftingStyle; label: string; desc: string }> = [
  {
    value: 'bodybuilding',
    label: 'Bodybuilding / Hypertrophy',
    desc: 'Focuses on controlled muscle growth and balanced volume.',
  },
  {
    value: 'powerlifting',
    label: 'Powerlifting / Strength',
    desc: 'Prioritizes barbell squat, bench press, and deadlift strength.',
  },
  {
    value: 'olympic_weightlifting',
    label: 'Olympic Weightlifting',
    desc: 'Emphasizes explosive triple-extension and barbell technique.',
  },
  {
    value: 'general_fitness',
    label: 'General Fitness',
    desc: 'Balanced mix of strength, stamina, and everyday athleticism.',
  },
  {
    value: 'unsure',
    label: 'Unsure (Recommended Mix)',
    desc: 'Balanced foundation across compound lifts and accessories.',
  },
];

const SESSION_LENGTH_OPTIONS: Array<{ value: 30 | 60 | 90; label: string }> = [
  { value: 30, label: '30 min' },
  { value: 60, label: '60 min' },
  { value: 90, label: '60+ min' },
];

export const IntakeWizardScreen: React.FC<IntakeWizardScreenProps> = () => {
  const { profile, activePlan, saveDraftStep, completeIntake, navigate } = useAppStore();
  const [step, setStep] = useState(1);
  const [error, setError] = useState<string | null>(null);

  const [draft, setDraft] = useState<Intake>(() => ({
    ...DEFAULT_DRAFT,
    ...(profile?.intakeDraft ?? profile?.intake ?? {}),
  }));

  const [imperialHeight, setImperialHeight] = useState(() =>
    cmToFeetInches(draft.heightCm)
  );
  const [imperialWeight, setImperialWeight] = useState(() =>
    kgToLbs(draft.weightKg)
  );

  const updateDraft = (patch: Partial<Intake>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    setError(null);
    void saveDraftStep(next);
  };

  const toggleUnits = (units: DisplayUnits) => {
    if (units === 'imperial') {
      setImperialHeight(cmToFeetInches(draft.heightCm));
      setImperialWeight(kgToLbs(draft.weightKg));
    }
    updateDraft({ displayUnits: units });
  };

  const toggleEquipment = (preset: EquipmentPreset) => {
    let next: EquipmentPreset[];
    if (preset === 'bodyweight_only') {
      next = draft.equipment.includes('bodyweight_only') ? [] : ['bodyweight_only'];
    } else {
      const withoutBodyweight = draft.equipment.filter((e) => e !== 'bodyweight_only');
      next = withoutBodyweight.includes(preset)
        ? withoutBodyweight.filter((e) => e !== preset)
        : [...withoutBodyweight, preset];
    }
    updateDraft({ equipment: next });
  };

  const handleNext = async () => {
    if (step === 8 && draft.equipment.length === 0) {
      setError('Select at least one equipment option.');
      return;
    }

    if (step < TOTAL_STEPS) {
      setStep((s) => s + 1);
      return;
    }

    const candidate: Intake = {
      ...draft,
      injuries: draft.injuries?.trim() ? draft.injuries.trim() : undefined,
    };

    const parsed = IntakeSchema.safeParse(candidate);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Please check your intake answers.');
      return;
    }

    await completeIntake(parsed.data);
  };

  const handleBack = () => {
    setError(null);
    if (step === 1) {
      navigate(activePlan ? '/plan' : '/');
      return;
    }
    setStep((s) => s - 1);
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-between px-5 py-8">
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            {activePlan && (
              <button
                type="button"
                onClick={() => navigate('/plan')}
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-800"
              >
                Back to Current Plan
              </button>
            )}
            <button
              type="button"
              onClick={handleBack}
              className="text-sm font-medium text-zinc-400 hover:text-white"
            >
              Back
            </button>
          </div>
          <span className="text-xs font-semibold uppercase tracking-wider text-amber-400">
            Step {step} of {TOTAL_STEPS}
          </span>
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
          <div
            className="h-full bg-amber-500 transition-all"
            style={{ width: `${(step / TOTAL_STEPS) * 100}%` }}
          />
        </div>

        {step === 1 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">Biological sex</h1>
            <p className="text-sm text-zinc-300">
              Used only to calibrate starting training volume and recovery expectations.
            </p>
            <div className="grid grid-cols-2 gap-3">
              {(['male', 'female'] as BiologicalSex[]).map((sex) => (
                <button
                  key={sex}
                  type="button"
                  onClick={() => updateDraft({ biologicalSex: sex })}
                  className={`rounded-xl border p-4 text-left font-medium capitalize ${
                    draft.biologicalSex === sex
                      ? 'border-amber-500 bg-amber-500/15 text-white'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                  }`}
                >
                  {sex}
                </button>
              ))}
            </div>
          </section>
        )}

        {step === 2 && (
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <h1 className="text-2xl font-bold text-white">Height &amp; weight</h1>
              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
                {(['imperial', 'metric'] as DisplayUnits[]).map((unit) => (
                  <button
                    key={unit}
                    type="button"
                    onClick={() => toggleUnits(unit)}
                    className={`rounded-md px-2.5 py-1 capitalize ${
                      draft.displayUnits === unit
                        ? 'bg-amber-500 font-semibold text-zinc-950'
                        : 'text-zinc-400'
                    }`}
                  >
                    {unit}
                  </button>
                ))}
              </div>
            </div>

            {draft.displayUnits === 'imperial' ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="text-xs text-zinc-400">Height (ft)</span>
                    <input
                      aria-label="Height feet"
                      type="number"
                      min={3}
                      max={8}
                      value={imperialHeight.feet}
                      onChange={(e) => {
                        const feet = Number(e.target.value) || 0;
                        setImperialHeight({ ...imperialHeight, feet });
                        updateDraft({
                          heightCm: feetInchesToCm(feet, imperialHeight.inches),
                        });
                      }}
                      className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2.5 text-white"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs text-zinc-400">Height (in)</span>
                    <input
                      aria-label="Height inches"
                      type="number"
                      min={0}
                      max={11}
                      value={imperialHeight.inches}
                      onChange={(e) => {
                        const inches = Number(e.target.value) || 0;
                        setImperialHeight({ ...imperialHeight, inches });
                        updateDraft({
                          heightCm: feetInchesToCm(imperialHeight.feet, inches),
                        });
                      }}
                      className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2.5 text-white"
                    />
                  </label>
                </div>
                <label className="block space-y-1">
                  <span className="text-xs text-zinc-400">Weight (lbs)</span>
                  <input
                    aria-label="Weight lbs"
                    type="number"
                    min={66}
                    max={660}
                    value={imperialWeight}
                    onChange={(e) => {
                      const lbs = Number(e.target.value) || 0;
                      setImperialWeight(lbs);
                      updateDraft({ weightKg: lbsToKg(lbs) });
                    }}
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2.5 text-white"
                  />
                </label>
              </div>
            ) : (
              <div className="space-y-4">
                <label className="block space-y-1">
                  <span className="text-xs text-zinc-400">Height (cm)</span>
                  <input
                    aria-label="Height cm"
                    type="number"
                    min={100}
                    max={250}
                    value={draft.heightCm}
                    onChange={(e) =>
                      updateDraft({ heightCm: Number(e.target.value) || 100 })
                    }
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2.5 text-white"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs text-zinc-400">Weight (kg)</span>
                  <input
                    aria-label="Weight kg"
                    type="number"
                    min={30}
                    max={300}
                    step="0.5"
                    value={draft.weightKg}
                    onChange={(e) =>
                      updateDraft({ weightKg: Number(e.target.value) || 30 })
                    }
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2.5 text-white"
                  />
                </label>
              </div>
            )}
          </section>
        )}

        {step === 3 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">Primary goal</h1>
            <div className="space-y-2.5">
              {(
                [
                  { value: 'weight_loss', label: 'Weight Loss & Conditioning' },
                  { value: 'maintain', label: 'Maintain Fitness & Strength' },
                  { value: 'muscle_gain', label: 'Muscle Gain & Hypertrophy' },
                ] as Array<{ value: PrimaryGoal; label: string }>
              ).map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => updateDraft({ primaryGoal: item.value })}
                  className={`w-full rounded-xl border p-4 text-left font-medium ${
                    draft.primaryGoal === item.value
                      ? 'border-amber-500 bg-amber-500/15 text-white'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </section>
        )}

        {step === 4 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">Experience level</h1>
            <div className="space-y-2.5">
              {(
                [
                  { value: 'beginner', label: 'Beginner (Under 1 year)' },
                  { value: 'intermediate', label: 'Intermediate (1–3 years)' },
                  { value: 'advanced', label: 'Advanced (3+ years)' },
                ] as Array<{ value: ExperienceLevel; label: string }>
              ).map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => updateDraft({ experienceLevel: item.value })}
                  className={`w-full rounded-xl border p-4 text-left font-medium ${
                    draft.experienceLevel === item.value
                      ? 'border-amber-500 bg-amber-500/15 text-white'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </section>
        )}

        {step === 5 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">Preferred lifting style</h1>
            <div className="space-y-2.5">
              {LIFTING_STYLE_OPTIONS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => updateDraft({ liftingStyle: item.value })}
                  className={`w-full rounded-xl border p-3.5 text-left ${
                    draft.liftingStyle === item.value
                      ? 'border-amber-500 bg-amber-500/15 text-white'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                  }`}
                >
                  <div className="font-medium">{item.label}</div>
                  <div className="mt-0.5 text-xs text-zinc-400">{item.desc}</div>
                </button>
              ))}
            </div>
          </section>
        )}

        {step === 6 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">Training days per week</h1>
            <div className="grid grid-cols-2 gap-3">
              {[3, 4, 5, 6].map((days) => (
                <button
                  key={days}
                  type="button"
                  onClick={() => updateDraft({ trainingDaysPerWeek: days })}
                  className={`rounded-xl border p-4 text-center text-lg font-semibold ${
                    draft.trainingDaysPerWeek === days
                      ? 'border-amber-500 bg-amber-500/15 text-white'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                  }`}
                >
                  {days} days
                </button>
              ))}
            </div>
          </section>
        )}

        {step === 7 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">Session length</h1>
            <div className="grid grid-cols-3 gap-2.5">
              {SESSION_LENGTH_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => updateDraft({ sessionLengthMinutes: opt.value })}
                  className={`rounded-xl border p-4 text-center text-base font-semibold ${
                    draft.sessionLengthMinutes === opt.value
                      ? 'border-amber-500 bg-amber-500/15 text-white'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </section>
        )}

        {step === 8 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">Available equipment</h1>
            <p className="text-sm text-zinc-400">
              Choose Full Gym for all Crunch-style commercial equipment, pick individual items, or select Bodyweight Only.
            </p>
            <div className="grid grid-cols-1 gap-2">
              {(Object.keys(EQUIPMENT_LABELS) as EquipmentPreset[]).map((preset) => {
                const selected = draft.equipment.includes(preset);
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => toggleEquipment(preset)}
                    className={`rounded-xl border px-4 py-3 text-left text-sm font-medium ${
                      selected
                        ? 'border-amber-500 bg-amber-500/15 text-white'
                        : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                    }`}
                  >
                    {EQUIPMENT_LABELS[preset]}
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {step === 9 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-bold text-white">
              Injuries or limitations (optional)
            </h1>
            <textarea
              aria-label="Injuries or movement limitations"
              rows={4}
              maxLength={MAX_INJURIES_CHARS}
              placeholder="e.g., mild left shoulder soreness on overhead presses"
              value={draft.injuries ?? ''}
              onChange={(e) => updateDraft({ injuries: e.target.value })}
              className="w-full rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-sm text-white placeholder:text-zinc-500"
            />
            <div className="flex justify-between text-xs text-zinc-400">
              <span>Not medical advice</span>
              <span>
                {(draft.injuries ?? '').length}/{MAX_INJURIES_CHARS}
              </span>
            </div>
          </section>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-rose-500/40 bg-rose-950/50 p-3 text-sm text-rose-200">
            {error}
          </p>
        )}
      </div>

      <div className="safe-bottom-bar pt-6">
        <button
          type="button"
          onClick={() => void handleNext()}
          className="w-full rounded-xl bg-amber-500 px-5 py-3.5 text-base font-semibold text-zinc-950 transition hover:bg-amber-400"
        >
          {step < TOTAL_STEPS ? 'Continue' : 'Finish Setup'}
        </button>
      </div>
    </main>
  );
};
