/**
 * The business's own contact fields, as the forms see them. (ux-3 D: the record's left-column
 * properties card that lived here is gone — the full contact page is the shared ficha, and its
 * «Datos del negocio» section reads these fields with the labels the business configured.)
 */
export type FieldType = "text" | "number" | "date" | "select" | "boolean";
export interface FieldDefView {
  id: string;
  key: string;
  label: string;
  type: FieldType;
  options: string[] | null;
}
