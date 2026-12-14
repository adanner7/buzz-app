import {
  ChartBarIcon,
  ChatsCircleIcon,
  CodeIcon,
  FileTextIcon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  PaletteIcon,
  PuzzleIcon,
  RobotIcon,
  UsersIcon,
} from "../shared/design-system/icons";

export const pluginCategoryDefinitions = [
  { id: "catch-up", label: "Catch up & search", icon: MagnifyingGlassIcon },
  { id: "messaging", label: "Messaging & calls", icon: ChatsCircleIcon },
  { id: "docs-files", label: "Docs & files", icon: FileTextIcon },
  { id: "tasks-projects", label: "Tasks & projects", icon: ListChecksIcon },
  { id: "agents", label: "Agents", icon: RobotIcon },
  { id: "engineering", label: "Engineering", icon: CodeIcon },
  { id: "data-insights", label: "Data & insights", icon: ChartBarIcon },
  { id: "people-communities", label: "People & communities", icon: UsersIcon },
  { id: "customize", label: "Appearance", icon: PaletteIcon },
] as const;

// Installed plugins may still publish the original discovery categories.
const legacyCategories = new Map<
  string,
  (typeof pluginCategoryDefinitions)[number]["id"]
>([
  ["communication", "messaging"],
  ["agent-tools", "agents"],
  ["developer-tools-and-integrations", "engineering"],
  ["people-and-communities", "people-communities"],
]);

export const otherPluginCategory = {
  id: "other",
  label: "Other",
  icon: PuzzleIcon,
} as const;

export function pluginCategory(category: string | undefined) {
  const key = legacyCategories.get(category ?? "") ?? category;
  return (
    pluginCategoryDefinitions.find(({ id }) => id === key) ??
    otherPluginCategory
  );
}
