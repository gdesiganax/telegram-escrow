import { Crown, Trash2, UserPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, api, type Permission, type Team, type TeamMember } from "../lib/api";
import { confirmDialog, haptic } from "../lib/telegram";
import { useToast } from "../components/Toast";
import { ErrorState, FullScreenLoader, Section, Spinner } from "../components/ui";

const PERMISSION_LABELS: Record<Permission, string> = {
  deals: "Deals & disputes",
  payouts: "Payouts & refunds",
  users: "Users & bans",
  settings: "Fees, limits, pause",
  broadcast: "Broadcasts",
};

function name(m: TeamMember) {
  return m.username ? `@${m.username}` : (m.firstName ?? `ID ${m.tgId}`);
}

export function AdminTeamPage() {
  const toast = useToast();
  const [team, setTeam] = useState<Team | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [who, setWho] = useState("");
  const [perms, setPerms] = useState<Set<Permission>>(new Set(["deals", "payouts"]));
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    api.admin
      .team()
      .then(setTeam)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load the team."));
  }, []);

  const info = team?.permissionInfo;

  const grant = async (target: string, permissions: Permission[]) => {
    setBusy(target);
    try {
      setTeam({ ...(await api.admin.grant(target, permissions)), permissionInfo: info });
      haptic.success();
      toast("Admin access saved");
      setWho("");
    } catch (err) {
      haptic.error();
      toast(err instanceof ApiError ? err.message : "Could not grant access");
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (m: TeamMember) => {
    if (!(await confirmDialog(`Remove admin access from ${name(m)}?`))) return;
    setBusy(m.tgId);
    try {
      setTeam({ ...(await api.admin.revoke(m.tgId)), permissionInfo: info });
      haptic.success();
      toast("Access removed");
    } catch (err) {
      haptic.error();
      toast(err instanceof ApiError ? err.message : "Could not remove access");
    } finally {
      setBusy(null);
    }
  };

  const toggle = (p: Permission) =>
    setPerms((s) => {
      const next = new Set(s);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });

  if (error) return <ErrorState message={error} />;
  if (!team) return <FullScreenLoader />;

  return (
    <div className="space-y-5 px-3 pt-4">
      <header className="px-1">
        <h1 className="text-xl font-bold">Admin team</h1>
        <p className="text-xs text-tg-hint">Only you (the owner) can see this page and give or remove access.</p>
      </header>

      <Section title="Owners">
        {team.owners.map((o) => (
          <div key={o.tgId} className="flex items-center gap-3 border-b border-tg-separator px-4 py-3 last:border-b-0">
            <Crown className="h-4 w-4 text-amber-500" />
            <span className="flex-1 text-[15px]">{name(o)}</span>
            <span className="text-xs text-tg-hint">full access</span>
          </div>
        ))}
      </Section>

      <Section title={`Admins (${team.admins.length})`}>
        {team.admins.length === 0 && <p className="px-4 py-3 text-sm text-tg-hint">No one else has admin access.</p>}
        {team.admins.map((a) => (
          <div key={a.tgId} className="space-y-2 border-b border-tg-separator px-4 py-3 last:border-b-0">
            <div className="flex items-center gap-2">
              <span className="flex-1 text-[15px] font-medium">{name(a)}</span>
              <button onClick={() => void revoke(a)} disabled={busy === a.tgId} className="rounded-lg p-1.5 text-red-500 active:bg-red-500/10" aria-label="Remove access">
                {busy === a.tgId ? <Spinner className="h-4 w-4" /> : <Trash2 className="h-4 w-4" />}
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(PERMISSION_LABELS) as Permission[]).map((p) => {
                const on = a.permissions.includes(p);
                return (
                  <button
                    key={p}
                    disabled={busy === a.tgId}
                    onClick={() => {
                      const next = on ? a.permissions.filter((x) => x !== p) : [...a.permissions, p];
                      if (next.length === 0) return void toast("Keep at least one permission, or remove the admin");
                      void grant(a.tgId, next);
                    }}
                    className={`rounded-full px-2.5 py-1 text-xs font-medium ${on ? "bg-tg-button text-tg-button-text" : "bg-tg-secondary-bg text-tg-hint"}`}
                  >
                    {PERMISSION_LABELS[p]}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </Section>

      <Section title="Give someone admin access">
        <div className="space-y-3 px-4 py-3">
          <input
            value={who}
            onChange={(e) => setWho(e.target.value)}
            placeholder="@username or numeric Telegram ID"
            className="w-full rounded-xl bg-tg-secondary-bg px-3 py-2.5 text-sm outline-none placeholder:text-tg-hint"
          />
          <div className="space-y-2">
            {(Object.keys(PERMISSION_LABELS) as Permission[]).map((p) => (
              <label key={p} className="flex items-start gap-3">
                <input type="checkbox" checked={perms.has(p)} onChange={() => toggle(p)} className="mt-1 h-4 w-4 accent-[var(--tg-theme-button-color,#2481cc)]" />
                <span>
                  <span className="block text-sm font-medium">{PERMISSION_LABELS[p]}</span>
                  {info && <span className="block text-xs text-tg-hint">{info[p]}</span>}
                </span>
              </label>
            ))}
          </div>
          <button
            disabled={!who.trim() || perms.size === 0 || busy !== null}
            onClick={() => void grant(who.trim(), [...perms])}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-tg-button py-2.5 text-sm font-semibold text-tg-button-text disabled:opacity-60"
          >
            {busy === who.trim() ? <Spinner className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />} Grant access
          </button>
          <p className="text-xs text-tg-hint">The person must have sent /start to the bot if you use their @username. They get a DM telling them they're an admin.</p>
        </div>
      </Section>
    </div>
  );
}
