/** Only the dedicated SDK experiment runner opts in. No persisted setting or ordinary provider call changes. */
export function modelTrialArm(env: NodeJS.ProcessEnv = process.env): 'baseline' | 'optimized' | undefined {
  const arm = env.DSH_SUBSCRIPTION_EXPERIMENT
  return arm === 'baseline' || arm === 'optimized' ? arm : undefined
}
