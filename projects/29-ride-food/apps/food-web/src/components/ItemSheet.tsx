import { useEffect, useState } from "react";
import { formatMinor, type MenuItem } from "@mirvo/core";
import { BottomSheet, Button, Checkbox, Stepper } from "@mirvo/ui";
import { FoodArt } from "./FoodArt";
import { DietTags } from "./DietTags";

export interface ItemChoice {
  item: MenuItem;
  quantity: number;
  optionIds: string[];
  optionSummary: string;
  unitPrice: number;
}

/** Dish details with its option groups (radio when one choice, checkboxes otherwise) and a quantity stepper. */
export function ItemSheet({ item, onClose, onAdd, disabledReason }: { item: MenuItem | null; onClose: () => void; onAdd: (c: ItemChoice) => void; disabledReason?: string }) {
  const [chosen, setChosen] = useState<Record<string, string[]>>({});
  const [quantity, setQuantity] = useState(1);

  useEffect(() => {
    if (!item) return;
    // preselect the first choice of every required single-choice group (the common case: size, spice)
    const init: Record<string, string[]> = {};
    for (const g of item.optionGroups) init[g.id] = g.min === 1 && g.max === 1 ? [g.choices[0]!.id] : [];
    setChosen(init);
    setQuantity(1);
    // keyed on the dish, not the object: a live menu update (new price) keeps the person's choices
  }, [item?.id]);

  if (!item) return null;
  const optionIds = item.optionGroups.flatMap((g) => chosen[g.id] ?? []);
  const unitPrice = item.price + item.optionGroups.flatMap((g) => g.choices.filter((c) => optionIds.includes(c.id))).reduce((s, c) => s + c.priceDelta, 0);
  const missing = item.optionGroups.find((g) => (chosen[g.id]?.length ?? 0) < g.min);
  const summary = item.optionGroups.flatMap((g) => g.choices.filter((c) => optionIds.includes(c.id)).map((c) => c.name)).join(", ");

  const toggle = (groupId: string, choiceId: string, single: boolean, max: number) => {
    setChosen((cur) => {
      const now = cur[groupId] ?? [];
      if (single) return { ...cur, [groupId]: [choiceId] };
      if (now.includes(choiceId)) return { ...cur, [groupId]: now.filter((x) => x !== choiceId) };
      if (now.length >= max) return cur;
      return { ...cur, [groupId]: [...now, choiceId] };
    });
  };

  return (
    <BottomSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={item.name}
      description={item.description}
      hero={<FoodArt imageKey={item.imageKey} rounded="rounded-none" className="aspect-[2/1] w-full" />}
      footer={
        <div className="flex items-center gap-3">
          <Stepper value={quantity} min={1} max={20} onChange={setQuantity} label={item.name} />
          <Button
            size="lg"
            className="flex-1"
            disabled={!!missing || !!disabledReason}
            onClick={() => onAdd({ item, quantity, optionIds, optionSummary: summary, unitPrice })}
          >
            {disabledReason ?? (missing ? `Choose ${missing.name.toLowerCase()}` : `Add ${quantity} for ${formatMinor(unitPrice * quantity)}`)}
          </Button>
        </div>
      }
    >
      <div className="flex items-center gap-3">
        <span className="text-heading text-ink">{formatMinor(item.price)}</span>
        <DietTags tags={item.tags} />
      </div>
      {item.optionGroups.map((g) => {
        const single = g.max === 1 && g.min === 1;
        return (
          <fieldset key={g.id} className="mt-5">
            <legend className="flex w-full items-baseline justify-between">
              <span className="text-label font-semibold text-ink">{g.name}</span>
              <span className="text-caption text-ink-muted">{g.min > 0 ? "Required" : g.max > 1 ? `Optional, up to ${g.max}` : "Optional"}</span>
            </legend>
            <div className="mt-1 divide-y divide-line">
              {g.choices.map((c) => {
                const selected = chosen[g.id]?.includes(c.id) ?? false;
                const full = !single && !selected && (chosen[g.id]?.length ?? 0) >= g.max;
                return (
                  <Checkbox
                    key={c.id}
                    kind={single ? "radio" : "checkbox"}
                    name={g.id}
                    checked={selected}
                    disabled={full}
                    onChange={() => toggle(g.id, c.id, single, g.max)}
                    label={c.name}
                    description={c.priceDelta > 0 ? `+ ${formatMinor(c.priceDelta)}` : undefined}
                  />
                );
              })}
            </div>
          </fieldset>
        );
      })}
    </BottomSheet>
  );
}
