"use client";

const STEPS = [
  { key: "PLACED", label: "Placed" },
  { key: "ACCEPTED", label: "Accepted" },
  { key: "PREPARING", label: "Preparing" },
  { key: "OUT_FOR_DELIVERY", label: "On the way" },
  { key: "DELIVERED", label: "Delivered" },
] as const;

export default function OrderStepper({
  status,
  compact = false,
}: {
  status: string;
  compact?: boolean;
}) {
  if (status === "CANCELLED") {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-tg-sm border border-red-200 bg-red-50 px-3 py-2 text-tg-xs font-medium text-red-800"
      >
        <span className="h-2 w-2 shrink-0 rounded-full bg-red-600" aria-hidden="true" />
        <span>Order cancelled</span>
      </div>
    );
  }

  const currentIdx = Math.max(
    0,
    STEPS.findIndex((s) => s.key === status)
  );

  return (
    <ol
      aria-label="Order progress"
      className="flex w-full items-start justify-between gap-1"
    >
      {STEPS.map((step, idx) => {
        const completed = idx < currentIdx;
        const active = idx === currentIdx;
        return (
          <li
            key={step.key}
            aria-current={active ? "step" : undefined}
            className="flex flex-1 flex-col items-center text-center"
          >
            <div className="flex w-full items-center">
              <div
                className={`h-0.5 flex-1 ${
                  idx === 0
                    ? "bg-transparent"
                    : completed || active
                      ? "bg-orange-500"
                      : "bg-stone-200"
                }`}
              />
              <span
                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 text-[10px] font-bold ${
                  active
                    ? "border-orange-700 bg-orange-700 text-white"
                    : completed
                      ? "border-emerald-700 bg-emerald-700 text-white"
                      : "border-stone-300 bg-white text-stone-600"
                }`}
              >
                {completed ? "✓" : idx + 1}
              </span>
              <div
                className={`h-0.5 flex-1 ${
                  idx === STEPS.length - 1
                    ? "bg-transparent"
                    : completed
                      ? "bg-orange-500"
                      : "bg-stone-200"
                }`}
              />
            </div>
            <span
              className={`mt-1 leading-tight ${compact ? "text-[10px]" : "text-[11px]"} ${
                active
                  ? "font-semibold text-orange-700"
                  : completed
                    ? "font-medium text-stone-800"
                    : "text-stone-600"
              }`}
            >
              {step.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
