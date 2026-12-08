// Jobs-page "needs provider check" list (decisions follow-up, Stream D,
// plan §2.3 D7).
//
// Server-fed: the page fetches listUnconfirmedForceCancels and passes it
// as initialData; this component renders it — one row per force-canceled
// subscription waiting for a provider check, with the provider-dashboard
// link and the MANAGE_JOBS-gated mark-checked action. The list has no
// pagination: it is a reconciliation queue, expected to be short.
//
// The mark-checked dialog collects the mandatory reason, then hands off
// to the shared StepUpDialog; the mutation runs only onVerified — the
// payments-refund / Jobs-requeue shape, not a new pattern. The row
// leaves the list on success (the service flipped the flag); checked
// ids are tracked locally so the list never shows stale rows.
//
// Bundle boundary: the row type below is local to this file. The page
// maps the service rows onto it (dates → ISO strings); this component
// never imports a service barrel.
"use client"

import { useState } from "react"
import { toast } from "sonner"
import { RiAlertLine } from "@remixicon/react"
import { useMarkForceCancelChecked } from "@sendcms/plans/queries"
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from "@sendcms/ui"
import {
  useLocale,
  useTranslation,
} from "@/components/admin/translation-provider"
import { formatDateTime } from "./plan-format"
import { StepUpDialog } from "./step-up-dialog"

/** One reconciliation row as the client sees it: the service row
    (`UnconfirmedForceCancelRow`) with the user flattened (no nested
    user object — the queue table's flat ownerName / ownerEmail shape)
    and dates serialised to ISO strings (server → client props). */
export type ForceCancelCheckRow = {
  id: string
  userName: string | null
  userEmail: string
  provider: string | null
  providerSubscriptionId: string | null
  reason: string | null
  forcedAt: string
  providerLastError: string | null
  providerDashboardUrl: string | null
}

export function JobsForceCancelTable({
  initialData,
  canManage,
}: {
  initialData: ForceCancelCheckRow[]
  canManage: boolean
}) {
  const { t } = useTranslation("jobs")
  const locale = useLocale()
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(new Set())
  const [checkRow, setCheckRow] = useState<ForceCancelCheckRow | null>(null)
  const [reason, setReason] = useState("")
  const [stepUpOpen, setStepUpOpen] = useState(false)

  // The hook arg is the selected row's id ("" while no dialog is
  // open); the mutation only ever runs with a row selected.
  const markChecked = useMarkForceCancelChecked(checkRow?.id ?? "")

  const rows = initialData.filter((row) => !checkedIds.has(row.id))

  async function confirmMarkChecked() {
    if (!checkRow || !reason.trim()) return
    try {
      await markChecked.mutateAsync({ reason: reason.trim() })
      setCheckedIds((prev) => new Set(prev).add(checkRow.id))
      toast.success(t("checkToast"))
      setCheckRow(null)
      setReason("")
    } catch {
      // Global mutation error toast already shown.
    }
  }

  function closeCheckDialog() {
    setCheckRow(null)
    setReason("")
  }

  if (rows.length === 0) {
    return (
      <EmptyState
        icon={RiAlertLine}
        title={t("checkEmptyTitle")}
        description={t("checkEmptyDescription")}
      />
    )
  }

  return (
    <>
      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("checkColSubscription")}</TableHead>
              <TableHead>{t("checkColUser")}</TableHead>
              <TableHead>{t("checkColProvider")}</TableHead>
              <TableHead>{t("checkColProviderSubscription")}</TableHead>
              <TableHead>{t("checkColReason")}</TableHead>
              <TableHead>{t("checkColForcedAt")}</TableHead>
              <TableHead>{t("checkColLastError")}</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell>
                  <span className="font-mono text-xs" title={row.id}>
                    {row.id}
                  </span>
                </TableCell>
                <TableCell>
                  <p className="font-medium">{row.userName ?? "—"}</p>
                  <p className="text-sm text-muted-foreground">
                    {row.userEmail}
                  </p>
                </TableCell>
                <TableCell>{row.provider ?? "—"}</TableCell>
                <TableCell>
                  {row.providerSubscriptionId ? (
                    <>
                      <p
                        className="font-mono text-xs"
                        title={row.providerSubscriptionId}
                      >
                        {row.providerSubscriptionId}
                      </p>
                      {row.providerDashboardUrl && (
                        <a
                          href={row.providerDashboardUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sm text-primary underline-offset-4 hover:underline"
                        >
                          {t("checkProviderLink")}
                        </a>
                      )}
                    </>
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell
                  className="max-w-48 truncate"
                  title={row.reason ?? ""}
                >
                  {row.reason ?? "—"}
                </TableCell>
                <TableCell>{formatDateTime(locale, row.forcedAt)}</TableCell>
                <TableCell
                  className="max-w-64 truncate"
                  title={row.providerLastError ?? ""}
                >
                  {row.providerLastError ?? "—"}
                </TableCell>
                <TableCell>
                  {canManage && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setCheckRow(row)}
                    >
                      {t("checkMarkChecked")}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {checkRow && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) closeCheckDialog()
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("checkMarkCheckedTitle")}</DialogTitle>
              <DialogDescription>
                {t("checkMarkCheckedDescription")}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1">
              <Label htmlFor="force-cancel-check-reason">
                {t("checkReasonLabel")}
              </Label>
              <Textarea
                id="force-cancel-check-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t("checkReasonPlaceholder")}
                maxLength={500}
                rows={3}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={closeCheckDialog}>
                {t("checkCancel")}
              </Button>
              <Button
                onClick={() => setStepUpOpen(true)}
                disabled={markChecked.isPending || reason.trim() === ""}
              >
                {t("checkConfirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Step-up: the mark-checked write runs only after the password
          re-entry — the Jobs-requeue shape. */}
      <StepUpDialog
        open={stepUpOpen}
        onOpenChange={setStepUpOpen}
        onVerified={() => void confirmMarkChecked()}
      />
    </>
  )
}
