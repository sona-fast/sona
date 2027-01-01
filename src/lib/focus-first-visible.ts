// After a control that held focus unmounts (a Clear filters button), focus
// goes to the first candidate that is rendered at the current width. A control
// a media query hides with display:none has no client rects and cannot take
// focus, so focusing it would leave focus on the body (WCAG 2.4.3).
export function focusFirstVisible(...candidates: (HTMLElement | null | undefined)[]): void {
	candidates.find((el) => el && el.getClientRects().length > 0)?.focus();
}
