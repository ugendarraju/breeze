//go:build windows

package hangwatch

import (
	"errors"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// jobObjectBasicAndIoAccountingInformation is the JOBOBJECTINFOCLASS value x/sys
// does not name.
const jobObjectBasicAndIoAccountingInformation = 8

// jobBasicAndIoAccounting mirrors JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION:
// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (declared by hand in syscleanup too;
// x/sys has neither struct) followed by IO_COUNTERS.
type jobBasicAndIoAccounting struct {
	TotalUserTime             int64
	TotalKernelTime           int64
	ThisPeriodTotalUserTime   int64
	ThisPeriodTotalKernelTime int64
	TotalPageFaultCount       uint32
	TotalProcesses            uint32
	ActiveProcesses           uint32
	TotalTerminatedProcesses  uint32
	IO                        windows.IO_COUNTERS
}

// JobCounters returns the CPU time (user + kernel) and the bytes read, written
// and otherwise transferred by every process that has run in the job.
func JobCounters(job windows.Handle) (cpu time.Duration, io uint64, err error) {
	var info jobBasicAndIoAccounting
	if err := windows.QueryInformationJobObject(job, jobObjectBasicAndIoAccountingInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), nil); err != nil {
		return 0, 0, err
	}
	cpu = time.Duration(info.TotalUserTime+info.TotalKernelTime) * 100 * time.Nanosecond
	io = info.IO.ReadTransferCount + info.IO.WriteTransferCount + info.IO.OtherTransferCount
	return cpu, io, nil
}

// JobPIDs lists the processes currently in the job (pattern:
// pamlifetime.jobProcessIDs), growing the buffer when the job holds more than
// it fits.
func JobPIDs(job windows.Handle) ([]uint32, error) {
	ptr := unsafe.Sizeof(uintptr(0))
	for capacity := uintptr(64); capacity <= 1<<16; capacity *= 4 {
		buffer := make([]byte, 8+ptr*capacity)
		err := windows.QueryInformationJobObject(job, windows.JobObjectBasicProcessIdList,
			uintptr(unsafe.Pointer(&buffer[0])), uint32(len(buffer)), nil)
		if errors.Is(err, windows.ERROR_MORE_DATA) {
			continue
		}
		if err != nil {
			return nil, err
		}
		assigned := *(*uint32)(unsafe.Pointer(&buffer[0]))
		listed := *(*uint32)(unsafe.Pointer(&buffer[4]))
		if assigned > listed {
			continue
		}
		ids := unsafe.Slice((*uintptr)(unsafe.Pointer(&buffer[8])), listed)
		out := make([]uint32, 0, listed)
		for _, id := range ids {
			out = append(out, uint32(id))
		}
		return out, nil
	}
	return nil, errors.New("job object process list is too large to read")
}

// SampleJob reads one Sample of a job: counters and process ids under the
// caller's protection of the handle, then the windows of those processes. The
// handle is not used during window enumeration, so a caller that guards it with
// a lock should call JobCounters/JobPIDs itself and ListWindows outside the lock.
func SampleJob(job windows.Handle) Sample {
	cpu, io, err := JobCounters(job)
	if err != nil {
		return Sample{}
	}
	pids, err := JobPIDs(job)
	if err != nil {
		return Sample{}
	}
	return Sample{OK: true, CPU: cpu, IO: io, IOKnown: true, Windows: ListWindows(pids)}
}
