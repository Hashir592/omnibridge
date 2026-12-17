import { Menu } from '@base-ui/react/menu';
import { useNavigate } from '@tanstack/react-router';
import { ChevronsUpDown, KeyRound, LogOut, MonitorX } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../app/session.tsx';
import { useToast } from '../kit/Toast.tsx';
import { useSignOut } from '../routes/auth/parts.tsx';
import { SignOutEverywhereDialog } from './SignOutEverywhere.tsx';

const item =
  'flex h-8 cursor-default items-center gap-2 rounded-[6px] px-2 outline-none select-none data-[highlighted]:bg-hover';

/** Avatar, name and role (PERM-1: Admin or Child) at the foot of the sidebar. */
export function UserLabel({
  user,
}: {
  user: { initials: string; name: string; isAdmin: boolean };
}) {
  return (
    <>
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-white/12 text-xs font-semibold text-white">
        {user.initials}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-13 font-medium">{user.name}</span>
        <span className="block truncate text-xs text-side-muted">
          {user.isAdmin ? 'Admin' : 'Child'}
        </span>
      </span>
    </>
  );
}

/**
 * The signed-in user's own menu: password and sign-out (USR-3, USR-6). Every user has it, whatever
 * tabs they have ticked, because Settings is for admins only.
 */
export function AccountMenu() {
  const { session } = useAppState();
  const navigate = useNavigate();
  const toast = useToast();
  const signOut = useSignOut();
  const [asking, setAsking] = useState(false);
  if (!session) return null;
  return (
    <>
      <Menu.Root>
        <Menu.Trigger
          aria-label={`Your account, ${session.user.name}`}
          className="mx-2 mb-2 flex items-center gap-2.5 rounded-ctl px-2 py-2 text-left hover:bg-side-hover"
        >
          <UserLabel user={session.user} />
          <ChevronsUpDown className="size-4 text-side-muted" aria-hidden />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="top" align="start" sideOffset={4} className="z-50">
            <Menu.Popup className="min-w-56 rounded-card border border-border bg-card p-1.5 text-sm text-ink shadow-pop outline-none">
              <Menu.Item
                className={item}
                onClick={() => void navigate({ to: '/sign-in/password-change' })}
              >
                <KeyRound className="size-4 text-ink-muted" aria-hidden /> Change password
              </Menu.Item>
              <Menu.Item
                className={item}
                onClick={() => {
                  setAsking(true);
                }}
              >
                <MonitorX className="size-4 text-ink-muted" aria-hidden /> Sign out everywhere
              </Menu.Item>
              <Menu.Item
                className={item}
                onClick={() => {
                  void signOut().then((ok) => {
                    if (!ok)
                      toast({
                        title: 'You are still signed in',
                        description: 'The server did not answer. Try again.',
                        tone: 'error',
                      });
                  });
                }}
              >
                <LogOut className="size-4 text-ink-muted" aria-hidden /> Sign out
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      <SignOutEverywhereDialog open={asking} onOpenChange={setAsking} />
    </>
  );
}
