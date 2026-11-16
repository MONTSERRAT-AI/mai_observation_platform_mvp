# Botones del recordatorio en el bot de Gallery

Cambios para el flujo **«Gallery - Visto y escribiendo»** (el bot de WhatsApp), escritos contra su
exportación real. Hoy un toque de botón llega como mensaje de tipo `button` sin `text.body` y el nodo
«Filter messages types» lo descarta en silencio. Con estos cambios:

| El cliente toca | Qué pasa |
|---|---|
| **«Confirmo»** (`confirm:<id>`) | MAI confirma la cita y el bot responde «¡Gracias, {nombre}! Te esperamos a las {hora}.». El toque y la respuesta quedan en el Inbox. Funciona aunque la conversación esté en modo humano. |
| «Confirmo», pero la cita ya no se puede confirmar (cancelada, pasada, realizada…) | El agente lo dice en una frase, con honestidad, y ofrece ayuda. En modo humano el bot no responde; la persona del equipo lo ve en el Inbox. |
| **«Necesito cambiarla»** (`change:<id>`) | El agente recibe: «El cliente tocó "Necesito cambiarla" en el recordatorio de su cita {id} del {fecha} a las {hora}… Ayúdalo a reprogramarla.» y usa `reprogramar_cita`. En modo humano el bot no responde; queda para el equipo. |
| Cualquier otra cosa (texto, «sí, ahí estaré», fotos…) | Exactamente el camino de hoy. El agente ve el recordatorio en el historial porque MAI lo guarda en la conversación. |

Antes de empezar: en el flujo, menú **⋯ → Download** para guardar una copia de respaldo.

## 1. Pega los nodos nuevos

Copia **todo** el bloque JSON del final de este documento, haz clic en un espacio vacío del lienzo del
flujo y pega (Cmd+V / Ctrl+V). Aparecen 9 nodos ya conectados entre sí, encima del «WhatsApp Trigger».

Revisa las credenciales (si alguna sale en rojo, ábrela y elígela):
- «Confirmar cita (recordatorio)», «Cita del recordatorio», «Inbox: toque del cliente» e «Inbox: respuesta
  de confirmación» → **MT_AI Handoff** (la misma de `agendar_cita`).
- «Enviar confirmación» → **WhatsApp account** (la misma de «Send message GALLERY»).

## 2. Cambia cuatro conexiones

1. Borra la flecha **«WhatsApp Trigger» → «Filter messages types»** (pasa el mouse por la flecha → papelera).
2. Une **«WhatsApp Trigger» → «¿Botón del recordatorio?»**.
3. Une la salida **«normal»** de «¿Botón del recordatorio?» → **«Filter messages types»**.
4. Une la salida de **«Contexto del botón»** → **«Switch: número entrante»**.

(«Contexto del botón» entra después de «Filter messages types» a propósito: ese filtro solo deja pasar texto.)

## 3. Tres cambios de expresión

En cada nodo, abre el campo indicado, busca el texto **exacto** de «Busca» (aparece una sola vez) y
reemplázalo por el de «Pon». Lo demás del campo no se toca. Si el botón no corrió, cada expresión
devuelve lo mismo que hoy.

<!-- edits:start -->
**3.1 · «① Push message + gate»** → campo *JSON (cuerpo)*

Busca:

```
text: event.messages[0].text.body,
```

Pon:

```
text: ($('Contexto del botón').isExecuted ? $('Contexto del botón').first().json.texto_inbox : event.messages[0].text.body),
```

**3.2 · «Buffer insert»** → campo *Options → Query Parameters*

Busca:

```
$('WhatsApp Trigger').item.json.messages[0].text.body
```

Pon:

```
($('Contexto del botón').isExecuted ? $('Contexto del botón').first().json.texto_inbox : $('WhatsApp Trigger').item.json.messages[0].text.body)
```

**3.3 · «AI Agent»** → campo *Prompt (User Message) — la última línea*

Busca:

```
$('WhatsApp Trigger').first().json.messages[0].text.body, $('① Push message + gate')
```

Pon:

```
($('Contexto del botón').isExecuted ? $('Contexto del botón').first().json.texto_agente : $('WhatsApp Trigger').first().json.messages[0].text.body), $('① Push message + gate')
```
<!-- edits:end -->

## 4. Guarda y prueba

Guarda el flujo (sigue activo). Con el recordatorio de prueba que te llegó desde MAI:
- toca **«Necesito cambiarla»** → el bot te pregunta para cuándo moverla;
- en otra prueba, toca **«Confirmo»** → «¡Gracias, …! Te esperamos a las …». La prueba de MAI trae una cita
  inventada, así que aquí lo normal es que el bot te diga que no la encontró: eso también prueba el camino.

Para la prueba real, crea una cita para dentro de ~70 minutos con tu número y espera el recordatorio.

## Nodos para pegar

<!-- nodes:start (generado por n8n/build-bot-buttons.mjs — no editar a mano) -->
```json
{
  "nodes": [
    {
      "parameters": {
        "rules": {
          "values": [
            {
              "conditions": {
                "options": {
                  "caseSensitive": true,
                  "leftValue": "",
                  "typeValidation": "strict",
                  "version": 2
                },
                "conditions": [
                  {
                    "id": "c72713b9-018f-4282-a7d3-a338c56af1bc",
                    "leftValue": "={{ (($json.messages || [])[0] || {}).type === 'button' && String(((($json.messages || [])[0] || {}).button || {}).payload || '').startsWith('confirm:') }}",
                    "rightValue": "",
                    "operator": {
                      "type": "boolean",
                      "operation": "true",
                      "singleValue": true
                    }
                  }
                ],
                "combinator": "and"
              },
              "renameOutput": true,
              "outputKey": "confirmar"
            },
            {
              "conditions": {
                "options": {
                  "caseSensitive": true,
                  "leftValue": "",
                  "typeValidation": "strict",
                  "version": 2
                },
                "conditions": [
                  {
                    "id": "5feb46d2-294d-44ac-af6d-c53489cd4892",
                    "leftValue": "={{ (($json.messages || [])[0] || {}).type === 'button' && String(((($json.messages || [])[0] || {}).button || {}).payload || '').startsWith('change:') }}",
                    "rightValue": "",
                    "operator": {
                      "type": "boolean",
                      "operation": "true",
                      "singleValue": true
                    }
                  }
                ],
                "combinator": "and"
              },
              "renameOutput": true,
              "outputKey": "cambiar"
            }
          ]
        },
        "options": {
          "fallbackOutput": "extra",
          "renameFallbackOutput": "normal"
        }
      },
      "id": "3bac099d-6370-41ff-a246-b52796f2a9f4",
      "name": "¿Botón del recordatorio?",
      "type": "n8n-nodes-base.switch",
      "typeVersion": 3.2,
      "position": [
        7776,
        2400
      ]
    },
    {
      "parameters": {
        "authentication": "genericCredentialType",
        "genericAuthType": "httpHeaderAuth",
        "method": "POST",
        "url": "=https://web-service-production-6e19.up.railway.app/api/scheduling/v1/appointments/{{ encodeURIComponent(String($json.messages[0].button.payload).slice('confirm:'.length).trim()) }}/confirm",
        "sendHeaders": true,
        "headerParameters": {
          "parameters": [
            {
              "name": "X-Workflow-Ref",
              "value": "={{ $workflow.id }}"
            }
          ]
        },
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "{\"source\":\"reminder\"}",
        "options": {
          "response": {
            "response": {
              "fullResponse": true,
              "neverError": true
            }
          },
          "timeout": 10000
        }
      },
      "id": "6e6c019b-cd6f-4875-ad11-2ddfc5aa64d0",
      "name": "Confirmar cita (recordatorio)",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [
        8000,
        2240
      ],
      "credentials": {
        "httpHeaderAuth": {
          "id": "9LrgkCyrTRD4uX1t",
          "name": "MT_AI Handoff"
        }
      },
      "onError": "continueRegularOutput"
    },
    {
      "parameters": {
        "conditions": {
          "options": {
            "caseSensitive": true,
            "leftValue": "",
            "typeValidation": "strict",
            "version": 2
          },
          "conditions": [
            {
              "id": "603fab16-16f9-43e6-a262-e4b44899d5d7",
              "leftValue": "={{ $json.statusCode === 200 }}",
              "rightValue": "",
              "operator": {
                "type": "boolean",
                "operation": "true",
                "singleValue": true
              }
            }
          ],
          "combinator": "and"
        },
        "options": {}
      },
      "id": "51e1398f-84bb-40d5-ab96-dd0a15f27d29",
      "name": "¿Cita confirmada?",
      "type": "n8n-nodes-base.if",
      "typeVersion": 2.2,
      "position": [
        8220,
        2240
      ]
    },
    {
      "parameters": {
        "jsCode": "// «Texto de confirmación» — la respuesta al tocar «Confirmo» (la cita quedó confirmada, o ya lo\n// estaba). El toque abrió la ventana de 24 h, así que va como texto normal, sin plantilla.\nconst appt = ($('Confirmar cita (recordatorio)').first().json.body || {}).appointment || {};\nconst name = String((appt.contact && appt.contact.name) || '').trim().split(/\\s+/)[0];\nconst time = String(appt.start_label || '').trim();\n// «3:00 p. m.» ya termina en punto: no se agrega otro.\nconst respuesta = `${name ? `¡Gracias, ${name}!` : '¡Gracias!'} ${time ? `Te esperamos a las ${time}${time.endsWith('.') ? '' : '.'}` : 'Te esperamos.'}`;\nreturn [{ json: { respuesta } }];\n"
      },
      "id": "cdcc8fa2-7867-40e5-afde-2a40f064ed62",
      "name": "Texto de confirmación",
      "type": "n8n-nodes-base.code",
      "typeVersion": 2,
      "position": [
        8440,
        2140
      ]
    },
    {
      "parameters": {
        "authentication": "genericCredentialType",
        "genericAuthType": "httpHeaderAuth",
        "method": "POST",
        "url": "https://web-service-production-6e19.up.railway.app/api/handoff/v1/messages",
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify({ workflow_ref: $workflow.id, conversation_ref: ($('WhatsApp Trigger').first().json.contacts[0].wa_id || $('WhatsApp Trigger').first().json.contacts[0].user_id), sender: 'user', text: (String($('WhatsApp Trigger').first().json.messages[0].button.text || '').trim() || 'Confirmo'), content_type: 'text', external_message_id: $('WhatsApp Trigger').first().json.messages[0].id, identity_label: 'whatsapp' }) }}",
        "options": {
          "timeout": 3000
        }
      },
      "id": "fec2735f-c29f-4e89-ae75-1689f13be08b",
      "name": "Inbox: toque del cliente",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [
        8660,
        2140
      ],
      "credentials": {
        "httpHeaderAuth": {
          "id": "9LrgkCyrTRD4uX1t",
          "name": "MT_AI Handoff"
        }
      },
      "onError": "continueRegularOutput"
    },
    {
      "parameters": {
        "method": "POST",
        "url": "=https://graph.facebook.com/v23.0/{{ $('WhatsApp Trigger').first().json.metadata.phone_number_id }}/messages",
        "authentication": "predefinedCredentialType",
        "nodeCredentialType": "whatsAppApi",
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify(Object.assign({ messaging_product: 'whatsapp', recipient_type: 'individual', type: 'text', text: { preview_url: false, body: $('Texto de confirmación').first().json.respuesta } }, (/^\\d+$/.test(String($('WhatsApp Trigger').first().json.contacts[0].wa_id || '')) ? { to: $('WhatsApp Trigger').first().json.contacts[0].wa_id } : { recipient: ($('WhatsApp Trigger').first().json.contacts[0].user_id || $('WhatsApp Trigger').first().json.contacts[0].wa_id) }))) }}",
        "options": {
          "timeout": 15000
        }
      },
      "id": "a522500c-9a61-497c-a893-a78b0c93aa7a",
      "name": "Enviar confirmación",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [
        8880,
        2140
      ],
      "credentials": {
        "whatsAppApi": {
          "id": "FxdAzVzJOibUd0pT",
          "name": "WhatsApp account"
        }
      }
    },
    {
      "parameters": {
        "authentication": "genericCredentialType",
        "genericAuthType": "httpHeaderAuth",
        "method": "POST",
        "url": "https://web-service-production-6e19.up.railway.app/api/handoff/v1/messages",
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify({ workflow_ref: $workflow.id, conversation_ref: ($('WhatsApp Trigger').first().json.contacts[0].wa_id || $('WhatsApp Trigger').first().json.contacts[0].user_id), sender: 'bot', text: $('Texto de confirmación').first().json.respuesta, external_message_id: $json.messages && $json.messages[0] ? $json.messages[0].id : undefined }) }}",
        "options": {
          "timeout": 3000
        }
      },
      "id": "73362185-e702-48c6-a16d-d71e2d20cb1b",
      "name": "Inbox: respuesta de confirmación",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [
        9100,
        2140
      ],
      "credentials": {
        "httpHeaderAuth": {
          "id": "9LrgkCyrTRD4uX1t",
          "name": "MT_AI Handoff"
        }
      },
      "onError": "continueRegularOutput"
    },
    {
      "parameters": {
        "authentication": "genericCredentialType",
        "genericAuthType": "httpHeaderAuth",
        "url": "https://web-service-production-6e19.up.railway.app/api/scheduling/v1/appointments",
        "sendQuery": true,
        "specifyQuery": "json",
        "jsonQuery": "={{ JSON.stringify(Object.assign({ active: 'true', compact: 'true' }, $('WhatsApp Trigger').first().json.contacts[0].wa_id ? { phone: $('WhatsApp Trigger').first().json.contacts[0].wa_id } : { external_id: $('WhatsApp Trigger').first().json.contacts[0].user_id })) }}",
        "sendHeaders": true,
        "headerParameters": {
          "parameters": [
            {
              "name": "X-Workflow-Ref",
              "value": "={{ $workflow.id }}"
            }
          ]
        },
        "options": {
          "response": {
            "response": {
              "neverError": true
            }
          },
          "timeout": 10000
        }
      },
      "id": "1e7dd18c-df2b-4fa0-a3c4-2d56b33a11b0",
      "name": "Cita del recordatorio",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [
        8000,
        2560
      ],
      "credentials": {
        "httpHeaderAuth": {
          "id": "9LrgkCyrTRD4uX1t",
          "name": "MT_AI Handoff"
        }
      },
      "onError": "continueRegularOutput"
    },
    {
      "parameters": {
        "jsCode": "// «Contexto del botón» — solo corre cuando el cliente tocó un botón del recordatorio y quien\n// responde es el agente: «Necesito cambiarla», o «Confirmo» cuando MAI no pudo confirmar.\n// Deja dos textos que el resto del flujo lee (ver los 3 cambios de expresión):\n//   texto_inbox  → lo que el cliente hizo, tal cual se ve en el Inbox («Necesito cambiarla»)\n//   texto_agente → el mensaje actual para el agente, con el contexto de la cita\nconst event = $('WhatsApp Trigger').first().json;\nconst msg = (event.messages && event.messages[0]) || {};\nconst button = msg.button || {};\nconst payload = String(button.payload || '');\nconst tapped = String(button.text || '').trim();\nconst appointmentId = payload.slice(payload.indexOf(':') + 1).trim();\n\nconst REFUSAL = {\n  appointment_cancelled: 'la cita ya estaba cancelada',\n  appointment_completed: 'la cita ya figura como realizada',\n  appointment_no_show: 'la cita ya no está activa',\n  appointment_in_past: 'la hora de la cita ya pasó',\n  appointment_not_found: 'no encontramos esa cita en la agenda',\n};\n\nlet textoInbox;\nlet textoAgente;\nif (payload.startsWith('change:')) {\n  textoInbox = tapped || 'Necesito cambiarla';\n  const list = $('Cita del recordatorio').first().json.appointments;\n  const appt = Array.isArray(list) ? list.find((a) => a && a.id === appointmentId) : null;\n  textoAgente = appt\n    ? `El cliente tocó \"${textoInbox}\" en el recordatorio de su cita ${appointmentId} del ${appt.date_label} a las ${appt.start_label} (dia_actual ${appt.day}, hora_actual ${appt.time}). Ayúdalo a reprogramarla.`\n    : `El cliente tocó \"${textoInbox}\" en el recordatorio de su cita ${appointmentId}, pero esa cita ya no aparece entre sus citas activas. Revisa ver_mis_citas antes de responder y ayúdalo.`;\n} else {\n  textoInbox = tapped || 'Confirmo';\n  const res = $('Confirmar cita (recordatorio)').first().json || {};\n  const code = res.body && res.body.error && res.body.error.code;\n  const reason = REFUSAL[code] || 'hubo un problema técnico al confirmarla';\n  textoAgente = `El cliente tocó \"${textoInbox}\" en el recordatorio de su cita ${appointmentId}, pero no se pudo confirmar: ${reason}. Díselo en una frase, con honestidad, y ofrécele ayuda (por ejemplo, agendar otra cita).`;\n}\n\nreturn [{ json: { ...event, texto_inbox: textoInbox, texto_agente: textoAgente } }];\n"
      },
      "id": "6ae0f9fb-112f-43c3-aa42-cda2757083b7",
      "name": "Contexto del botón",
      "type": "n8n-nodes-base.code",
      "typeVersion": 2,
      "position": [
        8440,
        2560
      ]
    }
  ],
  "connections": {
    "¿Botón del recordatorio?": {
      "main": [
        [
          {
            "node": "Confirmar cita (recordatorio)",
            "type": "main",
            "index": 0
          }
        ],
        [
          {
            "node": "Cita del recordatorio",
            "type": "main",
            "index": 0
          }
        ],
        []
      ]
    },
    "Confirmar cita (recordatorio)": {
      "main": [
        [
          {
            "node": "¿Cita confirmada?",
            "type": "main",
            "index": 0
          }
        ]
      ]
    },
    "¿Cita confirmada?": {
      "main": [
        [
          {
            "node": "Texto de confirmación",
            "type": "main",
            "index": 0
          }
        ],
        [
          {
            "node": "Contexto del botón",
            "type": "main",
            "index": 0
          }
        ]
      ]
    },
    "Texto de confirmación": {
      "main": [
        [
          {
            "node": "Inbox: toque del cliente",
            "type": "main",
            "index": 0
          }
        ]
      ]
    },
    "Inbox: toque del cliente": {
      "main": [
        [
          {
            "node": "Enviar confirmación",
            "type": "main",
            "index": 0
          }
        ]
      ]
    },
    "Enviar confirmación": {
      "main": [
        [
          {
            "node": "Inbox: respuesta de confirmación",
            "type": "main",
            "index": 0
          }
        ]
      ]
    },
    "Cita del recordatorio": {
      "main": [
        [
          {
            "node": "Contexto del botón",
            "type": "main",
            "index": 0
          }
        ]
      ]
    }
  }
}
```
<!-- nodes:end -->
