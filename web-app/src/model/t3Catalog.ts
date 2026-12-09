/**
 * Pure domain types and empty sentinel for the T3 Code provider/model/project catalog.
 */
export interface T3ModelSelectionOption {
  id: string;
  value: string;
}

export interface T3ModelSelection {
  instanceId: string;
  model: string;
  options?: T3ModelSelectionOption[];
}

export interface T3CatalogEffortValue {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface T3CatalogEffortDescriptor {
  id: string;
  label: string;
  defaultValue: string;
  values: T3CatalogEffortValue[];
}

export interface T3CatalogModel {
  slug: string;
  name: string;
  effort: T3CatalogEffortDescriptor | null;
}

export interface T3CatalogProvider {
  id: string;
  name: string;
  driver: string;
  status: string;
  models: T3CatalogModel[];
}

export interface T3TrackedFolder {
  name: string;
  path: string;
}

export interface T3CatalogProject {
  id: string;
  title: string;
  workspace_root: string;
  tracked_folders?: T3TrackedFolder[];
  default_model_selection: T3ModelSelection | null;
}

export interface T3Catalog {
  projects: T3CatalogProject[];
  providers: T3CatalogProvider[];
  default_project_id: string | null;
  default_model_selection: T3ModelSelection | null;
}

export const EMPTY_T3_CATALOG: T3Catalog = {
  projects: [],
  providers: [],
  default_project_id: null,
  default_model_selection: null,
};
