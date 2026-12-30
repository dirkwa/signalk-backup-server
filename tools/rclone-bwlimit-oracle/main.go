// Prints rclone's own reading of --bwlimit values, one JSON string per input line, to check
// src/services/cloud-transfer.ts against it: `go mod tidy && go run . < limits.jsonl`.
// Each output line is [limit, false] when rclone refuses it, else [limit, slowest upload
// bytes/s, slowest in either direction], null where no limit applies.
package main

import (
	"bufio"
	"encoding/json"
	"os"

	"github.com/rclone/rclone/fs"
)

func main() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 1<<20)
	out := json.NewEncoder(os.Stdout)
	for in.Scan() {
		var limit string
		if err := json.Unmarshal(in.Bytes(), &limit); err != nil {
			panic(err)
		}
		var timetable fs.BwTimetable
		if err := timetable.Set(limit); err != nil {
			_ = out.Encode([]any{limit, false})
			continue
		}
		var upload, slowest *int64
		for _, slot := range timetable {
			for i, rate := range []fs.SizeSuffix{slot.Bandwidth.Tx, slot.Bandwidth.Rx} {
				if rate <= 0 {
					continue
				}
				bytes := int64(rate)
				if i == 0 && (upload == nil || bytes < *upload) {
					upload = &bytes
				}
				if slowest == nil || bytes < *slowest {
					slowest = &bytes
				}
			}
		}
		_ = out.Encode([]any{limit, upload, slowest})
	}
}
