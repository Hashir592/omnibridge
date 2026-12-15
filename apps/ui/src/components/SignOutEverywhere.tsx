import { ConfirmDialog } from '../kit/Dialog.tsx';
import { useToast } from '../kit/Toast.tsx';
import { useSignOut } from '../routes/auth/parts.tsx';

/** USR-6: asks first, then ends every session of this user, this one included. */
export function SignOutEverywhereDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const toast = useToast();
  const signOut = useSignOut();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      destructive
      title="Sign out on every device?"
      description="Every session ends at once, including this one. You will need your password and authenticator code to sign in again."
      confirmLabel="Sign out everywhere"
      onConfirm={() => {
        void signOut(true).then((ok) => {
          if (!ok)
            toast({
              title: 'Nothing was signed out',
              description: 'The server did not answer. Try again.',
              tone: 'error',
            });
        });
      }}
    />
  );
}
