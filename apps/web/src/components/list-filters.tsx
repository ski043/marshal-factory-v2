import { PERIOD_PRESETS } from "@factory/core";
import type { ReactNode } from "react";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import type { PeriodChoice } from "../list-query";

export function FilterSelect({ name, label, value, children }: { name: string; label: string; value: string; children: ReactNode }) {
  return (
    <Field className="w-auto">
      <FieldLabel htmlFor={`filter-${name}`}>{label}</FieldLabel>
      <NativeSelect id={`filter-${name}`} name={name} defaultValue={value} size="sm">
        {children}
      </NativeSelect>
    </Field>
  );
}

export function PeriodFields({ choice, from, to, all }: { choice: PeriodChoice; from: string | undefined; to: string | undefined; all: string | null }) {
  return (
    <>
      <FilterSelect name="period" label="Period" value={choice === "all" ? "" : choice}>
        {all === null ? null : <NativeSelectOption value="">{all}</NativeSelectOption>}
        {Object.entries(PERIOD_PRESETS).map(([id, { label }]) => (
          <NativeSelectOption key={id} value={id}>
            {label}
          </NativeSelectOption>
        ))}
        <NativeSelectOption value="custom">Custom range</NativeSelectOption>
      </FilterSelect>
      <Field className="w-auto">
        <FieldLabel htmlFor="filter-from">From</FieldLabel>
        <Input id="filter-from" name="from" type="date" defaultValue={from} className="h-7" />
      </Field>
      <Field className="w-auto">
        <FieldLabel htmlFor="filter-to">To</FieldLabel>
        <Input id="filter-to" name="to" type="date" defaultValue={to} className="h-7" />
      </Field>
    </>
  );
}
