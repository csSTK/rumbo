import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  CircleAlert,
  Clock,
  GripVertical,
  Minus,
  Pencil,
  Plus,
  Route,
  Trash2,
  TriangleAlert,
} from "lucide-react";

// Lucide per docs/DESIGN.md: 2px stroke, currentColor, decorative (aria-hidden is lucide's default).
const LARGE = 20;
const SMALL = 14;

export const GripIcon = () => <GripVertical size={LARGE} strokeWidth={2} />;
export const TrashIcon = () => <Trash2 size={LARGE} strokeWidth={2} />;
export const MinusIcon = () => <Minus size={LARGE} strokeWidth={2} />;
export const ChevronUpIcon = () => <ChevronUp size={LARGE} strokeWidth={2} />;
export const ChevronDownIcon = () => <ChevronDown size={LARGE} strokeWidth={2} />;
export const PencilIcon = () => <Pencil size={LARGE} strokeWidth={2} />;
export const CheckIcon = () => <Check size={LARGE} strokeWidth={2} />;
export const PlusIcon = () => <Plus size={LARGE} strokeWidth={2} />;
export const ChevronLeftIcon = () => <ChevronLeft size={LARGE} strokeWidth={2} />;
export const ClockIcon = () => <Clock size={SMALL} strokeWidth={2} />;
export const RouteIcon = () => <Route size={SMALL} strokeWidth={2} />;
export const WarningIcon = () => <TriangleAlert size={SMALL} strokeWidth={2} />;
export const ErrorIcon = () => <CircleAlert size={SMALL} strokeWidth={2} />;
