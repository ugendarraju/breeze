package tamperguard

import (
	"fmt"
	"strconv"
	"strings"
)

func sscanEntry(e string, typ, flags *string, mask *uint32, sid *string) (int, error) {
	f := strings.Split(e, "|")
	if len(f) != 4 {
		return 0, fmt.Errorf("bad entry %q", e)
	}
	v, err := strconv.ParseUint(f[2], 16, 32)
	if err != nil {
		return 0, err
	}
	*typ, *flags, *mask, *sid = f[0], f[1], uint32(v), f[3]
	return 4, nil
}
