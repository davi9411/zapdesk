# Chamado pela tarefa "wa-leitor-ao-acordar" quando o PC volta da suspensão: espera a rede e pede ao leitor para reiniciar.
Start-Sleep -Seconds 60
Set-Content -Path 'C:\wa-leitor\reiniciar-leitor' -Value ([DateTimeOffset]::Now.ToUnixTimeMilliseconds())
