"""Run the canonical value-dashboard queries and a bounded, anonymous sample via psql."""
import argparse
import os
from pathlib import Path
import subprocess

HERE = Path(__file__).resolve().parent


def tagged(sql, tag):
    # Use the same markers and terminator as runTagged in valueDashboard.ts.
    return sql.split(f'-- {tag}\n', 1)[1].split(';', 1)[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tenant', required=True)
    parser.add_argument('--client', required=True)
    parser.add_argument('--workflow', required=True, help='Nombre exacto en el dashboard')
    parser.add_argument('--desde', default='2026-10-22')
    parser.add_argument('--hasta', default='2026-11-20')
    parser.add_argument('--send-node', default='', help='Nodo que devuelve el acuse de Meta al enviar')
    parser.add_argument('--log-node', default='', help='Nodo que registra esa respuesta en la plataforma')
    parser.add_argument('--human-stop', default='', help='Nodo terminal exclusivo de la derivación humana')
    parser.add_argument('--superseded-stop', default='', help='Nodo terminal exclusivo de la supresión por mensaje posterior')
    args = parser.parse_args()

    reference = (HERE / 'consultas.sql').read_text()
    runtime = (HERE.parents[1] / 'src/db/repositories/valueDashboardSql.ts').read_text()
    sql = (HERE / 'coincidencia-respuestas.sql').read_text()
    for tag in ('Q0', 'Q1', 'Q1b', 'Q9'):
        query = tagged(reference, tag)
        if query != tagged(runtime, tag):
            raise SystemExit(f'{tag} difiere entre la referencia y el código. Revisa la metodología.')
        sql = sql.replace(f'/* {tag} */', query)
        if tag == 'Q1':
            ctes, separator, _ = query.partition('\nSELECT t.n8n_workflow_id,')
            if not separator:
                raise SystemExit('Q1 cambió de estructura. Revisa la selección de la muestra.')
            sql = sql.replace('/* CTE de Q1 */', ctes)

    command = ['psql', '-X', '-w', '-q', '--set=ON_ERROR_STOP=1', '--pset=pager=off']
    for key, value in vars(args).items():
        command.extend(['-v', f'{key}={value}'])
    # libpq gets connection details from the environment or PGSERVICE, never from argv.
    env = dict(os.environ, PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=60s',
               PGAPPNAME='value-dashboard-readonly')
    return subprocess.run(command + ['-f', '-'], input=sql, text=True, env=env).returncode


if __name__ == '__main__':
    raise SystemExit(main())
