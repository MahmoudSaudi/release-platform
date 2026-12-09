{{/*
Common labels applied to every object.
*/}}
{{- define "platform.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: platform
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: release-platform
{{- end -}}

{{/*
Selector labels for a single component.
Usage: include "platform.selector" (dict "root" . "component" "api")
*/}}
{{- define "platform.selector" -}}
app.kubernetes.io/name: platform
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/*
Resolve an image reference and REFUSE anything that is not a digest.

This is the chart-level enforcement of ADR-004/ADR-010: a mutable tag must
never reach the cluster, because then "what is running" stops being provable.

Usage: include "platform.image" (dict "name" "api" "image" .Values.images.api)
*/}}
{{- define "platform.image" -}}
{{- $name := .name -}}
{{- $image := .image -}}
{{- $digest := required (printf "images.%s.digest is empty: this chart deploys by digest, never by tag (see docs/KUBERNETES.md)" $name) $image.digest -}}
{{- if not (hasPrefix "sha256:" $digest) -}}
{{- fail (printf "images.%s.digest must look like sha256:<64 hex chars>, got %q" $name $digest) -}}
{{- end -}}
{{- printf "%s@%s" $image.repository $digest -}}
{{- end -}}
