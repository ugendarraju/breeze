package softwaregate

import (
	"fmt"
	"strings"
	"time"
)

// Prompt copy (wave 1, legacy Yes/No renderer).
//
// The Windows helper draws a MB_YESNO box with No as the default button and
// appends its own legend built from the actions: "Select Yes to close apps
// and update now, or No to update later." So the body carries no legend of
// its own, and the labels are phrased to read well in that sentence.
const (
	PromptTitle    = "Apps need to close to finish updates"
	ActionCloseNow = "Close apps and update now"
	ActionLater    = "Update later"

	WarningTitle = "Updates will close apps soon"
)

// promptBody builds the question text. lastPostponement adds the final
// sentence when choosing Later now spends the last postponement.
func promptBody(p Payload, loc *time.Location, now time.Time, lastPostponement bool) string {
	names := make([]string, 0, len(p.Packages))
	for _, pkg := range p.Packages {
		names = append(names, pkg.Name)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Your IT team is updating %s.", joinNames(names))
	if len(p.Programs) > 0 {
		fmt.Fprintf(&b, " These apps must close first: %s.", joinNames(p.Programs))
	}
	b.WriteString(" Save your work.")
	fmt.Fprintf(&b, "\n\nIf you choose Later, the update runs when this computer has been idle for %d minutes, and no later than %s. Open apps will be closed then.",
		p.IdleMinutes, formatDeadline(p.DeadlineAt, loc, now))
	if lastPostponement {
		b.WriteString("\n\nThis is the last postponement.")
	}
	return b.String()
}

// warningBody is the 5-minute notice.
func warningBody(p Payload) string {
	if len(p.Programs) == 0 {
		return "In 5 minutes apps will close to finish updates"
	}
	return fmt.Sprintf("In 5 minutes %s will close to finish updates", joinNames(p.Programs))
}

// isLastPostponement reports whether a Later answer to the next prompt spends
// the last postponement (or there are none to spend).
func isLastPostponement(l *Ledger) bool {
	return l.PostponesUsed+1 >= l.Payload.MaxPostpones
}

// formatDeadline renders the deadline in local time: "6:00 PM" today, with the
// weekday added when it falls on another day ("Tue 6:00 AM").
func formatDeadline(deadline time.Time, loc *time.Location, now time.Time) string {
	if loc == nil {
		loc = time.Local
	}
	d := deadline.In(loc)
	n := now.In(loc)
	if d.Year() == n.Year() && d.YearDay() == n.YearDay() {
		return d.Format("3:04 PM")
	}
	return d.Format("Mon 3:04 PM")
}

// joinNames lists names as "A", "A and B", "A, B and C", capping the list so
// the dialog stays readable (and under the helper's 2 KB body limit).
func joinNames(names []string) string {
	extra := 0
	if len(names) > maxListedNames {
		extra = len(names) - (maxListedNames - 1)
		names = names[:maxListedNames-1]
	}
	parts := append([]string(nil), names...)
	if extra > 0 {
		parts = append(parts, fmt.Sprintf("%d more", extra))
	}
	switch len(parts) {
	case 0:
		return ""
	case 1:
		return parts[0]
	default:
		return strings.Join(parts[:len(parts)-1], ", ") + " and " + parts[len(parts)-1]
	}
}
