import { AGENT_HARNESSES } from "../../pi/harnessCatalog";
import { useLocale } from "../../i18n/LocaleContext";
import { agentEnvironmentCopy } from "../../i18n/copy/agentEnvironment";
import { controlPlaneMessage } from "../../i18n/copy/controlPlane";
import type { AgentEnvironmentState } from "../../runtime/useAgentEnvironment";
import { Button } from "../ui";
import { Dot } from "./SettingsShared";

/** Presentational helper rendered only by the existing SettingsDialog. */
export function AgentEnvironmentSection({ state }: { state: AgentEnvironmentState }) {
  const { locale } = useLocale();
  const t = agentEnvironmentCopy[locale];
  const latestCheckedAt = state.engines?.reduce<number | undefined>((latest, item) => {
    const ts = item.checkedAt;
    if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0 || ts >= 8.64e15) return latest;
    return latest === undefined || ts > latest ? ts : latest;
  }, undefined);
  return <div className="settings-agent-environment" aria-busy={state.busy || Boolean(state.installing)}>
    <div className="settings-environment-heading">
      <p className="settings-intro">{t.intro}</p>
      <Button size="sm" disabled={state.busy || Boolean(state.installing)} loading={state.busy} onClick={() => void state.refresh()}>{state.busy ? t.checking : t.refresh}</Button>
    </div>
    <p className="settings-note">{t.scope}</p>
    {latestCheckedAt !== undefined ? <p className="settings-note settings-environment-checked">{t.checked} · <time dateTime={new Date(latestCheckedAt).toISOString()}>{new Date(latestCheckedAt).toLocaleString(locale)}</time></p> : null}
    {state.failed ? <p className="settings-note" role="alert">{t.failed}</p> : null}
    {state.install && state.installation?.supported ? <p className="settings-note">{t.installHint}</p> : null}
    {state.install && state.installation?.supported === false ? <p className="settings-note">{t.installUnavailable}</p> : null}
    {state.installationError ? <p className="settings-note" role="alert">{t.installErrors[state.installationError]}</p> : null}
    {state.installationAuthError ? <p className="settings-note" role="alert">{controlPlaneMessage(locale, state.installationAuthError)}</p> : null}
    <div className="settings-list">
      {AGENT_HARNESSES.map(engine => {
        const result = state.engines?.find(item => item.id === engine.id);
        const ready = result?.available;
        const plan = state.installation?.plans.find(item => item.id === engine.id);
        const job = state.installation?.job?.engineId === engine.id ? state.installation.job : undefined;
        return <section className="settings-row settings-environment-row" key={engine.id} aria-label={engine.label}>
          <div className="settings-row-main">
            <div className="settings-row-title"><strong>{engine.label}</strong></div>
            <span className="settings-row-sub">{engine.kind === "sdk" ? t.sdk : t.cli}{result?.version ? ` · ${result.version}` : ""}</span>
            {result && !ready ? <p className="settings-note">{t.reasons[result.issue ?? "check_failed"] ?? t.reasons.check_failed}</p> : null}
            {state.install && plan ? <small className="settings-note">{t.compatibleVersion} {plan.version} · <a href={plan.sourceUrl} target="_blank" rel="noreferrer">{t.officialSource}</a></small> : null}
            {job ? <p className="settings-note" role={job.status === "failed" || job.status === "interrupted" ? "alert" : "status"}>{job.status === "running" ? t.installPhases[job.phase] : job.status === "succeeded" ? t.installComplete : t.installErrors[job.code ?? "install_failed"]}</p> : null}
          </div>
          <div className="settings-environment-actions">
            <span className="settings-status" data-tone={ready === true ? "ok" : ready === false ? "error" : "muted"}><Dot />{ready === true ? t.ready : ready === false ? t.unavailable : state.busy ? t.checking : t.unknown}</span>
            {state.install && state.installation?.supported && engine.kind === "cli" ? <Button size="sm" disabled={!plan || state.busy || Boolean(state.installing)} loading={state.installing === engine.id} onClick={() => void state.install?.(engine.id)}>{state.installing === engine.id ? t.installing : result?.version ? t.reinstall : t.install}</Button> : null}
          </div>
        </section>;
      })}
    </div>
  </div>;
}
