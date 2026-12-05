$ErrorActionPreference = "Stop"

& cargo @args
exit $LASTEXITCODE
