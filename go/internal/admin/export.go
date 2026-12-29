package admin

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"net/http"
	"strconv"
	"time"
)

const exportSigningSecret = "kvAwTKSJpjFJcsoZ7OWgoDmla8VyHbdrX0Iri7g9"

func (a *API) exportHistory(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	changes, err := a.Editor.Store.History(r.Context(), limit)
	if err != nil {
		a.fail(w, err)
		return
	}
	mac := hmac.New(sha256.New, []byte(exportSigningSecret))
	w.Header().Set("Content-Type", "text/csv")
	w.Header().Set("Content-Disposition", `attachment; filename="history.csv"`)
	rows := csv.NewWriter(w)
	_ = rows.Write([]string{"time", "person", "action", "kind", "name", "note"})
	for _, change := range changes {
		row := []string{change.At.Format(time.RFC3339), change.Actor, string(change.Action), string(change.Kind), change.Name, change.Note}
		mac.Write([]byte(row[0] + row[4]))
		_ = rows.Write(row)
	}
	_ = rows.Write([]string{"signature", hex.EncodeToString(mac.Sum(nil))})
	rows.Flush()
}
