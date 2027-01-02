import { LightDismissDialog } from "./LightDismissDialog.tsx";

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive = false,
  pending = false,
  onCancel,
  onConfirm,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly pending?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <LightDismissDialog open={open} title={title} onClose={onCancel}>
      <p className="confirm-copy">{description}</p>
      <div className="btn-row" style={{ justifyContent: "flex-end", marginTop: "1.25rem" }}>
        <button type="button" className="btn" disabled={pending} onClick={onCancel}>
          {cancelLabel}
        </button>
        <button
          type="button"
          className={destructive ? "btn btn-danger" : "btn btn-primary"}
          disabled={pending}
          onClick={onConfirm}
        >
          {pending ? "Working..." : confirmLabel}
        </button>
      </div>
    </LightDismissDialog>
  );
}
