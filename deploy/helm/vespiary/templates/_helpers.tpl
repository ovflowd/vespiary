{{- define "vespiary.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "vespiary.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "vespiary.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "vespiary.selectorLabels" -}}
app.kubernetes.io/name: {{ include "vespiary.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "vespiary.labels" -}}
helm.sh/chart: {{ include "vespiary.chart" . }}
{{ include "vespiary.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "vespiary.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "vespiary.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "vespiary.image" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}
{{- end -}}

{{- define "vespiary.storeSecret" -}}
{{- default (printf "%s-store" (include "vespiary.fullname" .)) .Values.store.existingSecret -}}
{{- end -}}

{{- define "vespiary.hasStore" -}}
{{- if or .Values.store.url .Values.store.existingSecret -}}true{{- end -}}
{{- end -}}

{{/* The seed with the dashboard settings derived from the ingress host, unless the values set them. */}}
{{- define "vespiary.seed" -}}
{{- $seed := deepCopy (default dict .Values.seed) -}}
{{- if and .Values.ingress.enabled .Values.ingress.host -}}
{{- $settings := default dict (get $seed "settings") -}}
{{- $scheme := ternary "https" "http" .Values.ingress.tls.enabled -}}
{{- $url := printf "%s://%s" $scheme .Values.ingress.host -}}
{{- if not (hasKey $settings "dashboard") -}}
{{- $_ := set $settings "dashboard" (dict "rpId" .Values.ingress.host "origins" (list $url)) -}}
{{- end -}}
{{- if not (hasKey $settings "instance") -}}
{{- $_ := set $settings "instance" (dict "publicUrl" $url) -}}
{{- end -}}
{{- $_ := set $seed "settings" $settings -}}
{{- end -}}
{{- toYaml $seed -}}
{{- end -}}

{{- define "vespiary.validate" -}}
{{- $mode := .Values.cluster.mode -}}
{{- if not (has $mode (list "standalone" "member" "satellite")) -}}
{{- fail (printf "cluster.mode must be standalone, member or satellite, not %q" $mode) -}}
{{- end -}}
{{- if and (gt (int .Values.replicaCount) 1) (eq $mode "standalone") -}}
{{- fail "replicaCount > 1 needs cluster.mode member (shared PostgreSQL)" -}}
{{- end -}}
{{- if and (gt (int .Values.replicaCount) 1) (eq $mode "satellite") -}}
{{- fail "cluster.mode satellite runs one pod per release: a node token binds to the first node that joins, so give each extra satellite its own release and token" -}}
{{- end -}}
{{- if and (eq $mode "member") (not (include "vespiary.hasStore" .)) -}}
{{- fail "cluster.mode member needs a PostgreSQL store: set store.existingSecret or store.url" -}}
{{- end -}}
{{- if and (eq $mode "member") (not .Values.masterKey.existingSecret) -}}
{{- fail "cluster.mode member needs masterKey.existingSecret: every member must decrypt with the same key" -}}
{{- end -}}
{{- if and (include "vespiary.hasStore" .) (not .Values.persistence.enabled) (not .Values.masterKey.existingSecret) -}}
{{- fail "a PostgreSQL store without persistence needs masterKey.existingSecret: the key would go with the pod" -}}
{{- end -}}
{{- if and (eq $mode "satellite") (or (not .Values.cluster.primaryUrl) (not .Values.cluster.nodeToken.existingSecret)) -}}
{{- fail "cluster.mode satellite needs cluster.primaryUrl and cluster.nodeToken.existingSecret" -}}
{{- end -}}
{{- if and (.Values.postgresql).enabled (include "vespiary.hasStore" .) -}}
{{- fail "postgresql.enabled brings its own database: leave store.url and store.existingSecret empty" -}}
{{- end -}}
{{- if and (.Values.postgresql).enabled (ne $mode "standalone") -}}
{{- fail "postgresql.enabled is for one standalone pod: members share a database of their own, in store.existingSecret" -}}
{{- end -}}
{{- if and .Values.store.url (not (regexMatch "^postgres(ql)?://" .Values.store.url)) -}}
{{- fail "store.url must be a postgres:// URL; leave it empty for SQLite" -}}
{{- end -}}
{{- if and .Values.ingress.enabled (not .Values.ingress.host) -}}
{{- fail "ingress.enabled needs ingress.host" -}}
{{- end -}}
{{- end -}}
