import type { CSSProperties } from 'react';
import { sliderTickClass } from '../../common/slider-ticks';
import { TRIGGER_LAB_SLIDER_TICKS, TRIGGER_LAB_ZONE_TICKS, type TriggerLabSliderRange } from './model';

export type TriggerLabMeterProps = {
  label: string;
  value: number;
  /** What the slider can reach in the current mode; null when the mode doesn't use it. */
  range: TriggerLabSliderRange | null;
  disabled?: boolean;
  onChange: (value: number) => void;
  onCommit: (value: number) => void;
};

/**
 * A slider drawn across the trigger's whole pull. Only the part the firmware
 * can really reach is draggable, so a position on the track is a position on
 * the trigger and the parts an effect can't use stay visible but blocked.
 */
export function TriggerLabMeter({ label, value, range, disabled = false, onChange, onCommit }: TriggerLabMeterProps) {
  const ticks = range?.kind === 'level' ? TRIGGER_LAB_SLIDER_TICKS : TRIGGER_LAB_ZONE_TICKS;
  const min = range?.min ?? 0;
  const max = range?.max ?? 0;
  const span = max - min;
  const fill = span > 0 ? ((value - min) / span) * 100 : 0;

  function commitValue(element: HTMLInputElement) {
    onCommit(Number(element.value));
  }

  return (
    <div
      className={`range-control trigger-lab-meter ${range ? '' : 'unused'}`}
      style={{ '--meter-min': min, '--meter-max': max } as CSSProperties}
    >
      <div className="trigger-lab-meter-rail">
        {!range || min > 0 ? <span className="trigger-lab-meter-blocked before" aria-hidden="true" /> : null}
        {range && max < 100 ? <span className="trigger-lab-meter-blocked after" aria-hidden="true" /> : null}
        {range ? (
          <input
            type="range"
            min={min}
            max={max}
            step={range.step}
            value={value}
            disabled={disabled}
            aria-label={label}
            style={{ '--range-fill': `${fill}%` } as CSSProperties}
            onChange={(event) => onChange(Number(event.currentTarget.value))}
            onBlur={(event) => commitValue(event.currentTarget)}
            onKeyUp={(event) => commitValue(event.currentTarget)}
            onPointerCancel={(event) => commitValue(event.currentTarget)}
            onPointerUp={(event) => commitValue(event.currentTarget)}
          />
        ) : null}
      </div>
      <div className="range-ticks" aria-hidden="true">
        {ticks.map((tick) => {
          const tickClass = sliderTickClass(tick, 100);
          const unavailable = !range || tick < min || tick > max;
          return (
            <span key={tick} className={unavailable ? `${tickClass ?? ''} unavailable`.trim() : tickClass} />
          );
        })}
      </div>
    </div>
  );
}
