import { h } from './dom';

export interface SimControls {
  el: HTMLElement;
}

export const SIM_SPEEDS = [0.25, 0.5, 1, 2, 4] as const;

export function createSimControls(on: { play(p: boolean): void; speed(f: number): void; reset(): void }): SimControls {
  const play = h('button', { id: 'play', text: 'Pause' });
  let playing = true;
  play.addEventListener('click', () => {
    playing = !playing;
    play.textContent = playing ? 'Pause' : 'Play';
    on.play(playing);
  });
  const reset = h('button', { id: 'reset', text: 'Reset' });
  reset.addEventListener('click', () => on.reset());
  const speedBtns = SIM_SPEEDS.map((f) => {
    const b = h('button', { className: 'speed', text: `${f}×` });
    b.dataset.speed = String(f);
    b.addEventListener('click', () => {
      for (const o of speedBtns) o.classList.toggle('on', o === b);
      on.speed(f);
    });
    return b;
  });
  speedBtns[2].classList.add('on');
  return { el: h('div', { id: 'sim' }, h('div', { className: 'row' }, play, reset), h('div', { className: 'row' }, ...speedBtns)) };
}
