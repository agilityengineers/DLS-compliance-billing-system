// components/admin/clients/guardian-fields.tsx — the two yes/no questions
// every client is asked, shared by intake and the record so both read the
// same way: "Does the client have a guardian?" and "Does the client have a
// rep payee?". A "Yes" opens the fields for who that is and how to reach
// them; a "No" is recorded as "Not applicable" rather than left blank, so a
// record that has been asked can be told from one that has not.
"use client";

import { GUARDIANSHIP_STATUSES, GUARDIAN_REQUIRED_STATUSES } from "@/lib/api/admin";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { selectClass } from "./format";

export type YesNo = "" | "yes" | "no";

export interface GuardianDraft {
  guardianshipStatus: string;
  guardianName: string;
  guardianRelationship: string;
  guardianPhone: string;
  guardianEmail: string;
  guardianAddress1: string;
  guardianAddress2: string;
  guardianCity: string;
  guardianState: string;
  guardianZip: string;
}

export interface RepPayeeDraft {
  repPayeeStatus: string;
  repPayeeName: string;
  repPayeeNumber: string;
  repPayeePhone: string;
  repPayeeEmail: string;
  repPayeeAddress1: string;
  repPayeeAddress2: string;
  repPayeeCity: string;
  repPayeeState: string;
  repPayeeZip: string;
}

export const emptyGuardian = (): GuardianDraft => ({
  guardianshipStatus: "",
  guardianName: "",
  guardianRelationship: "",
  guardianPhone: "",
  guardianEmail: "",
  guardianAddress1: "",
  guardianAddress2: "",
  guardianCity: "",
  guardianState: "",
  guardianZip: "",
});

export const emptyRepPayee = (): RepPayeeDraft => ({
  repPayeeStatus: "",
  repPayeeName: "",
  repPayeeNumber: "",
  repPayeePhone: "",
  repPayeeEmail: "",
  repPayeeAddress1: "",
  repPayeeAddress2: "",
  repPayeeCity: "",
  repPayeeState: "",
  repPayeeZip: "",
});

/** The guardianship types a "Yes" chooses between. */
const GUARDIAN_TYPES = GUARDIANSHIP_STATUSES.filter((s) => GUARDIAN_REQUIRED_STATUSES.includes(s));

export const hasGuardian = (status: string): YesNo =>
  GUARDIAN_REQUIRED_STATUSES.includes(status) ? "yes" : status === "Not applicable" ? "no" : "";

export const hasRepPayee = (status: string): YesNo => (status === "Rep payee" ? "yes" : status === "Not applicable" ? "no" : "");

/** A yes / no question as a pair of radio buttons; `required` makes the form insist on an answer. */
export function YesNoQuestion({
  name,
  question,
  value,
  onChange,
  required = false,
}: {
  name: string;
  question: string;
  value: YesNo;
  onChange: (value: "yes" | "no") => void;
  required?: boolean;
}) {
  return (
    <div role="radiogroup" aria-labelledby={`${name}-question`} className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <span id={`${name}-question`} className="text-sm font-medium">{question}</span>
      <span className="flex items-center gap-4">
        {(["yes", "no"] as const).map((option) => (
          <label key={option} className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name={name}
              value={option}
              required={required}
              className="h-4 w-4 accent-[#5F7161]"
              checked={value === option}
              onChange={() => onChange(option)}
            />
            {option === "yes" ? "Yes" : "No"}
          </label>
        ))}
      </span>
    </div>
  );
}

function TextField<K extends string>({
  idPrefix,
  field,
  label,
  value,
  onChange,
  type = "text",
  className,
  ...extra
}: {
  idPrefix: string;
  field: K;
  label: string;
  value: string;
  onChange: (field: K, value: string) => void;
  type?: string;
  className?: string;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value" | "type" | "id">) {
  const id = `${idPrefix}-${field}`;
  return (
    <div className={`space-y-1.5 ${className ?? ""}`}>
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type={type} value={value} onChange={(e) => onChange(field, e.target.value)} {...extra} />
    </div>
  );
}

/** What a call site may add to one input: required, placeholder, maxLength and the like. */
type FieldExtras = Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value" | "type" | "id" | "className">;

const GRID = "grid gap-4 sm:grid-cols-2 lg:grid-cols-3";

/**
 * "Does the client have a guardian?" and, on a yes, who the guardian is.
 * Name, cell phone and email are required then: the API refuses a record
 * that names a guardian nobody can reach.
 */
export function GuardianFields({
  value,
  onChange,
  idPrefix = "client",
  firstName,
  requireAnswer = false,
  gridClass = GRID,
}: {
  value: GuardianDraft;
  onChange: <K extends keyof GuardianDraft>(field: K, value: string) => void;
  idPrefix?: string;
  firstName?: string;
  /** Intake insists on a yes or a no; an older record may still be unanswered. */
  requireAnswer?: boolean;
  gridClass?: string;
}) {
  const answer = hasGuardian(value.guardianshipStatus);
  const field = <K extends keyof GuardianDraft>(key: K, label: string, type = "text", extra: FieldExtras = {}) => (
    <TextField idPrefix={idPrefix} field={key} label={label} type={type} value={value[key]} onChange={onChange} {...extra} />
  );
  return (
    <div className="space-y-4">
      <YesNoQuestion
        name={`${idPrefix}-has-guardian`}
        question={`Does ${firstName || "the client"} have a guardian?`}
        value={answer}
        required={requireAnswer}
        onChange={(a) => onChange("guardianshipStatus", a === "no" ? "Not applicable" : answer === "yes" ? value.guardianshipStatus : "Guardian")}
      />
      {answer === "yes" && (
        <>
          <p className="text-sm text-muted-foreground">
            Who decides for {firstName || "this client"} and how to reach them. Name, cell phone and email are required.
          </p>
          <div className={gridClass}>
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-guardianshipStatus`}>Type of guardianship</Label>
              <select
                id={`${idPrefix}-guardianshipStatus`}
                className={selectClass}
                value={value.guardianshipStatus}
                onChange={(e) => onChange("guardianshipStatus", e.target.value)}
              >
                {GUARDIAN_TYPES.map((g) => (
                  <option key={g} value={g}>{g}</option>
                ))}
              </select>
            </div>
            {field("guardianName", "Guardian name", "text", { required: true, autoComplete: "off" })}
            {field("guardianRelationship", "Relationship to client", "text", { placeholder: "Mother, brother, public guardian…" })}
            {field("guardianPhone", "Guardian cell phone", "tel", { required: true })}
            {field("guardianEmail", "Guardian email", "email", { required: true })}
            {field("guardianAddress1", "Guardian address")}
            {field("guardianAddress2", "Address line 2")}
            {field("guardianCity", "City")}
            {field("guardianState", "State", "text", { maxLength: 2, placeholder: "CO" })}
            {field("guardianZip", "ZIP", "text", { maxLength: 10 })}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * "Does the client have a rep payee?" and, on a yes, who receives and manages
 * the client's benefits. Name, cell phone and email are required then.
 */
export function RepPayeeFields({
  value,
  onChange,
  idPrefix = "client",
  firstName,
  requireAnswer = false,
  gridClass = GRID,
}: {
  value: RepPayeeDraft;
  onChange: <K extends keyof RepPayeeDraft>(field: K, value: string) => void;
  idPrefix?: string;
  firstName?: string;
  requireAnswer?: boolean;
  gridClass?: string;
}) {
  const answer = hasRepPayee(value.repPayeeStatus);
  const field = <K extends keyof RepPayeeDraft>(key: K, label: string, type = "text", extra: FieldExtras = {}) => (
    <TextField idPrefix={idPrefix} field={key} label={label} type={type} value={value[key]} onChange={onChange} {...extra} />
  );
  return (
    <div className="space-y-4">
      <YesNoQuestion
        name={`${idPrefix}-has-rep-payee`}
        question={`Does ${firstName || "the client"} have a rep payee?`}
        value={answer}
        required={requireAnswer}
        onChange={(a) => onChange("repPayeeStatus", a === "yes" ? "Rep payee" : "Not applicable")}
      />
      {answer === "yes" && (
        <>
          <p className="text-sm text-muted-foreground">
            Who receives and manages {firstName ? `${firstName}’s` : "the client’s"} benefits. Name, cell phone and email are required; add the payee or
            account number when the arrangement has one.
          </p>
          <div className={gridClass}>
            {field("repPayeeName", "Rep payee name", "text", { required: true, autoComplete: "off" })}
            {field("repPayeeNumber", "Payee / account number")}
            {field("repPayeePhone", "Rep payee cell phone", "tel", { required: true })}
            {field("repPayeeEmail", "Rep payee email", "email", { required: true })}
            {field("repPayeeAddress1", "Rep payee address")}
            {field("repPayeeAddress2", "Address line 2")}
            {field("repPayeeCity", "City")}
            {field("repPayeeState", "State", "text", { maxLength: 2, placeholder: "CO" })}
            {field("repPayeeZip", "ZIP", "text", { maxLength: 10 })}
          </div>
        </>
      )}
    </div>
  );
}
