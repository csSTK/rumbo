import { DayTitle } from "../DayTitle";

interface Props {
  number: number;
  title: string | null;
  canEdit: boolean;
  onRename: (title: string | null) => void;
  focus?: boolean;
  onFocused?: () => void;
}

/** The open day's title with inline rename (editors). Mount with `key={day.id}` so the draft resets per day. */
export function DayHeaderSection({ number, title, canEdit, onRename, focus, onFocused }: Props) {
  return <DayTitle number={number} title={title} canEdit={canEdit} onRename={onRename} focus={focus} onFocused={onFocused} />;
}
