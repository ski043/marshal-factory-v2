"use client";

import type { ProviderId } from "@factory/core";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { disconnect } from "../../app/(dashboard)/connect/actions";

export function DisconnectButton({ provider, label }: { provider: ProviderId; label: string }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant="outline" size="sm" />}>Disconnect</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {label}?</AlertDialogTitle>
          <AlertDialogDescription>The stored credential is deleted. Jobs on {label} cannot start until you connect it again.</AlertDialogDescription>
        </AlertDialogHeader>
        <form action={disconnect}>
          <input type="hidden" name="provider" value={provider} />
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button type="submit" variant="destructive">
              Disconnect
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
