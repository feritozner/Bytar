package network

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"
)

type IPInfo struct {
	IP       string `json:"ip"`
	City     string `json:"city"`
	Country  string `json:"country"`
	Loc      string `json:"loc"`
	Org      string `json:"org"`
	Postal   string `json:"postal"`
	Timezone string `json:"timezone"`
}

var ipStats struct {
	sync.Mutex
	day                  string
	today, total, failed int
}

func ipCount(ok bool) {
	ipStats.Lock()
	defer ipStats.Unlock()
	if d := time.Now().Format("2006-01-02"); ipStats.day != d {
		ipStats.day, ipStats.today = d, 0
	}
	ipStats.today++
	ipStats.total++
	if !ok {
		ipStats.failed++
	}
}

func IPStats() (today, total, failed int) {
	ipStats.Lock()
	defer ipStats.Unlock()
	return ipStats.today, ipStats.total, ipStats.failed
}

func GetIPInfo(ip string) (*IPInfo, error) {
	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("https://ipinfo.io/" + ip + "/json")
	if err != nil {
		ipCount(false)
		return nil, err
	}
	defer resp.Body.Close()

	var info IPInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		ipCount(false)
		return nil, err
	}
	ipCount(info.Country != "")
	return &info, nil
}

func ScanIPFormatted(ip string) (string, error) {
	info, err := GetIPInfo(ip)
	if err != nil {
		return "", err
	}
	result := fmt.Sprintf("IP:        %s\nCity:      %s\nCountry:   %s\nLocation:  %s\nOrg:       %s\nPostal:    %s\nTimezone:  %s",
		info.IP, info.City, info.Country, info.Loc, info.Org, info.Postal, info.Timezone)
	return result, nil
}
