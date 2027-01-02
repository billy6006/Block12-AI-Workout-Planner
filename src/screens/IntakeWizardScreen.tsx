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

interface IntakeWizardScreenProps {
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

function measurementFields(intake: Intake) {
  const { feet, inches } = cmToFeetInches(intake.heightCm);
  // At the metric minimum, rounding down would display an invalid 3 ft 3 in or 66 lb.
  return {
    feet: String(feet),
    inches: String(feet === 3 && intake.heightCm >= 100 ? Math.max(4, inches) : inches),
    lbs: String(intake.weightKg >= 30 ? Math.max(66.1, kgToLbs(intake.weightKg)) : kgToLbs(intake.weightKg)),
    cm: String(intake.heightCm), kg: String(intake.weightKg),
  };
}

type Measurements = ReturnType<typeof measurementFields>;

function measurementError(fields: Measurements, units: DisplayUnits) {
  if (units === 'imperial') {
    const feet = Number(fields.feet);
    const inches = Number(fields.inches);
    if (!fields.inches || !Number.isInteger(inches) || inches < 0 || inches > 11) {
      return 'Enter whole inches from 0 to 11.';
    }
    if (!Number.isInteger(feet) || feet < 3 || feet > 8) return 'Enter whole feet from 3 to 8.';
    const lbs = Number(fields.lbs);
    if (!(lbs >= 66.1 && lbs <= 661)) return 'Enter a weight from 66.1 to 661 lb.';
  } else if (!(Number(fields.kg) >= 30 && Number(fields.kg) <= 300)) {
    return 'Enter a weight from 30 to 300 kg.';
  }
  const height = units === 'metric' ? Number(fields.cm) : feetInchesToCm(Number(fields.feet), Number(fields.inches));
  if (!(height >= 100 && height <= 250)) return units === 'metric'
    ? 'Enter a height from 100 to 250 cm.'
    : 'Enter a height from 3 ft 4 in to 8 ft 2 in.';
  return null;
}

export const IntakeWizardScreen: React.FC<IntakeWizardScreenProps> = () => {
  const { profile, activePlan, saveDraftStep, completeIntake, navigate } = useAppStore();
  const [step, setStep] = useState(1);
  const [error, setError] = useState<string | null>(null);

  const [draft, setDraft] = useState<Intake>(() => ({
    ...DEFAULT_DRAFT,
    ...(profile?.intakeDraft ?? profile?.intake ?? {}),
  }));

  const [fields, setFields] = useState(() => measurementFields(draft));

  const updateDraft = (patch: Partial<Intake>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    setError(null);
    void saveDraftStep(next);
  };

  const editMeasurement = (name: keyof Measurements, value: string) => {
    const next = { ...fields, [name]: value };
    setFields(next);
    setError(null);
    if (measurementError(next, draft.displayUnits)) return;
    if (draft.displayUnits === 'metric') {
      updateDraft({ heightCm: Number(next.cm), weightKg: Number(next.kg) });
      return;
    }
    // Keep full precision when the user hasn't changed a rounded display value.
    const saved = measurementFields(draft);
    updateDraft({
      heightCm: next.feet === saved.feet && next.inches === saved.inches
        ? draft.heightCm : feetInchesToCm(Number(next.feet), Number(next.inches)),
      weightKg: next.lbs === saved.lbs ? draft.weightKg : lbsToKg(Number(next.lbs)),
    });
  };

  const toggleUnits = (units: DisplayUnits) => {
    if (units === draft.displayUnits) return;
    const issue = measurementError(fields, draft.displayUnits);
    if (issue) return setError(issue);
    setFields(measurementFields(draft));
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
    if (step === 2) {
      const issue = measurementError(fields, draft.displayUnits);
      if (issue) return setError(issue);
    }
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
              onClick={handleBack}
              className="h-8 px-2 text-[13px] font-medium text-[#a8a59e] hover:text-[#f0efe9]"
            >
              Back
            </button>
          </div>
          <span className="font-mono-tabular text-xs font-medium text-[#fbbf24]">
            Step {step} of {TOTAL_STEPS}
          </span>
        </div>

        <div className="h-1 w-full overflow-hidden rounded-full bg-[#21201d]">
          <div
            className="h-full bg-[#f59e0b] transition-[width] duration-200"
            style={{ width: `${(step / TOTAL_STEPS) * 100}%` }}
          />
        </div>

        {step === 1 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Biological sex
            </h1>
            <p className="text-sm text-[#a8a59e]">
              Used only to calibrate starting training volume and recovery expectations.
            </p>
            <div className="grid grid-cols-2 gap-3">
              {(['male', 'female'] as BiologicalSex[]).map((sex) => (
                <button
                  key={sex}
                  type="button"
                  onClick={() => updateDraft({ biologicalSex: sex })}
                  className={`rounded-[12px] border p-4 text-left font-medium capitalize transition-colors duration-150 ${
                    draft.biologicalSex === sex
                      ? 'border-[#f59e0b]/60 bg-[#f59e0b]/[0.14] text-[#f0efe9]'
                      : 'border-white/[0.08] bg-[#171614] text-[#a8a59e] hover:text-[#f0efe9]'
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
              <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
                Height &amp; weight
              </h1>
              <div className="inline-flex rounded-[10px] border border-white/[0.08] bg-[#171614] p-1 text-xs">
                {(['imperial', 'metric'] as DisplayUnits[]).map((unit) => (
                  <button
                    key={unit}
                    type="button"
                    onClick={() => toggleUnits(unit)}
                    className={`rounded-[7px] px-3 py-1 capitalize transition-colors duration-150 ${
                      draft.displayUnits === unit
                        ? 'raised-control font-medium text-[#f0efe9]'
                        : 'text-[#a8a59e] hover:text-[#f0efe9]'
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
                    <span className="text-xs text-[#a8a59e]">Height (ft)</span>
                    <input
                      aria-label="Height feet"
                      type="number"
                      min={3}
                      max={8}
                      value={fields.feet}
                      onChange={(e) => editMeasurement('feet', e.target.value)}
                      className="font-mono-tabular h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-[#f0efe9] focus:border-[#f59e0b] focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs text-[#a8a59e]">Height (in)</span>
                    <input
                      aria-label="Height inches"
                      type="number"
                      min={0}
                      max={11}
                      value={fields.inches}
                      onChange={(e) => editMeasurement('inches', e.target.value)}
                      className="font-mono-tabular h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-[#f0efe9] focus:border-[#f59e0b] focus:outline-none"
                    />
                  </label>
                </div>
                <label className="block space-y-1">
                  <span className="text-xs text-[#a8a59e]">Weight (lbs)</span>
                  <input
                    aria-label="Weight lbs"
                    type="number"
                    min={66.1}
                    max={661}
                    step="any"
                    value={fields.lbs}
                    onChange={(e) => editMeasurement('lbs', e.target.value)}
                    className="font-mono-tabular h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-[#f0efe9] focus:border-[#f59e0b] focus:outline-none"
                  />
                </label>
              </div>
            ) : (
              <div className="space-y-4">
                <label className="block space-y-1">
                  <span className="text-xs text-[#a8a59e]">Height (cm)</span>
                  <input
                    aria-label="Height cm"
                    type="number"
                    min={100}
                    max={250}
                    value={fields.cm}
                    onChange={(e) => editMeasurement('cm', e.target.value)}
                    className="font-mono-tabular h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-[#f0efe9] focus:border-[#f59e0b] focus:outline-none"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs text-[#a8a59e]">Weight (kg)</span>
                  <input
                    aria-label="Weight kg"
                    type="number"
                    min={30}
                    max={300}
                    step="0.5"
                    value={fields.kg}
                    onChange={(e) => editMeasurement('kg', e.target.value)}
                    className="font-mono-tabular h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-[#f0efe9] focus:border-[#f59e0b] focus:outline-none"
                  />
                </label>
              </div>
            )}
          </section>
        )}

        {step === 3 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Primary goal
            </h1>
            <div className="space-y-2">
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
                  className={`w-full rounded-[12px] border p-4 text-left font-medium transition-colors duration-150 ${
                    draft.primaryGoal === item.value
                      ? 'border-[#f59e0b]/60 bg-[#f59e0b]/[0.14] text-[#f0efe9]'
                      : 'border-white/[0.08] bg-[#171614] text-[#a8a59e] hover:text-[#f0efe9]'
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
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Experience level
            </h1>
            <div className="space-y-2">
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
                  className={`w-full rounded-[12px] border p-4 text-left font-medium transition-colors duration-150 ${
                    draft.experienceLevel === item.value
                      ? 'border-[#f59e0b]/60 bg-[#f59e0b]/[0.14] text-[#f0efe9]'
                      : 'border-white/[0.08] bg-[#171614] text-[#a8a59e] hover:text-[#f0efe9]'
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
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Preferred lifting style
            </h1>
            <div className="space-y-2">
              {LIFTING_STYLE_OPTIONS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => updateDraft({ liftingStyle: item.value })}
                  className={`w-full rounded-[12px] border p-4 text-left transition-colors duration-150 ${
                    draft.liftingStyle === item.value
                      ? 'border-[#f59e0b]/60 bg-[#f59e0b]/[0.14] text-[#f0efe9]'
                      : 'border-white/[0.08] bg-[#171614] text-[#a8a59e] hover:text-[#f0efe9]'
                  }`}
                >
                  <div className="font-medium">{item.label}</div>
                  <div className="mt-1 text-xs text-[#78756e]">{item.desc}</div>
                </button>
              ))}
            </div>
          </section>
        )}

        {step === 6 && (
          <section className="space-y-4">
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Training days per week
            </h1>
            <div className="grid grid-cols-2 gap-3">
              {[3, 4, 5, 6].map((days) => (
                <button
                  key={days}
                  type="button"
                  onClick={() => updateDraft({ trainingDaysPerWeek: days })}
                  className={`font-mono-tabular rounded-[12px] border p-4 text-center text-lg font-medium transition-colors duration-150 ${
                    draft.trainingDaysPerWeek === days
                      ? 'border-[#f59e0b]/60 bg-[#f59e0b]/[0.14] text-[#f0efe9]'
                      : 'border-white/[0.08] bg-[#171614] text-[#a8a59e] hover:text-[#f0efe9]'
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
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Session length
            </h1>
            <div className="grid grid-cols-3 gap-3">
              {SESSION_LENGTH_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => updateDraft({ sessionLengthMinutes: opt.value })}
                  className={`font-mono-tabular rounded-[12px] border p-4 text-center text-base font-medium transition-colors duration-150 ${
                    draft.sessionLengthMinutes === opt.value
                      ? 'border-[#f59e0b]/60 bg-[#f59e0b]/[0.14] text-[#f0efe9]'
                      : 'border-white/[0.08] bg-[#171614] text-[#a8a59e] hover:text-[#f0efe9]'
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
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Available equipment
            </h1>
            <p className="text-sm text-[#a8a59e]">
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
                    className={`rounded-[12px] border px-4 py-3 text-left text-sm font-medium transition-colors duration-150 ${
                      selected
                        ? 'border-[#f59e0b]/60 bg-[#f59e0b]/[0.14] text-[#f0efe9]'
                        : 'border-white/[0.08] bg-[#171614] text-[#a8a59e] hover:text-[#f0efe9]'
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
            <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
              Injuries or limitations (optional)
            </h1>
            <textarea
              aria-label="Injuries or movement limitations"
              rows={4}
              maxLength={MAX_INJURIES_CHARS}
              placeholder="e.g., mild left shoulder soreness on overhead presses"
              value={draft.injuries ?? ''}
              onChange={(e) => updateDraft({ injuries: e.target.value })}
              className="w-full rounded-[10px] border border-white/[0.08] bg-[#121110] p-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
            />
            <div className="flex justify-between text-xs text-[#78756e]">
              <span>Not medical advice</span>
              <span className="font-mono-tabular">
                {(draft.injuries ?? '').length}/{MAX_INJURIES_CHARS}
              </span>
            </div>
          </section>
        )}

        {error && (
          <p
            role="alert"
            className="rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-3 text-sm text-[#fb7185]"
          >
            {error}
          </p>
        )}
      </div>

      <div className="safe-bottom-bar pt-6">
        <button
          type="button"
          onClick={() => void handleNext()}
          className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-5 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24]"
        >
          {step < TOTAL_STEPS ? 'Continue' : 'Finish Setup'}
        </button>
      </div>
    </main>
  );
};
